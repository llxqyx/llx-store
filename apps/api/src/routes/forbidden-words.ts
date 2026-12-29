import { Prisma, type PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requirePlatformPermission,
  requireUser,
  writePlatformAudit,
} from "../auth.js";
import { badRequest, conflict, notFound } from "../errors.js";
import {
  FORBIDDEN_ACTIONS,
  FORBIDDEN_RISK_LEVELS,
  normalizeForbiddenWord,
  normalizeForMatch,
  parseForbiddenWordImport,
  parseForbiddenWords,
  serializeForbiddenWord,
  type ParsedForbiddenWords,
} from "../forbidden-word-service.js";

/**
 * 违禁词总部后台：仅平台管理员（platform.tenants.read 读、
 * platform.tenants.manage 写），分站/商家管理员无权查看或修改词表；
 * 总部更新后所有分站商家申请统一按新规则判定。
 * 添加支持单个/批量：后端按中英文逗号、顿号、分号、换行真实拆分
 * （空格仅在 splitBySpace 明确选择时拆），每词一条独立记录，去重
 * 不重复插入，返回成功/重复/无效/失败统计。
 * 命中处理方式由规则决定：直接拦截/转人工/标记风险允许/要求资质，
 * 不把所有敏感词一律封禁。
 */
export function registerForbiddenWordRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  const idParam = z.object({ id: z.string().min(1).max(128) });
  const ruleFields = {
    category: z.string().trim().max(60).nullable().optional(),
    enabled: z.boolean().optional(),
    note: z.string().trim().max(500).nullable().optional(),
    riskLevel: z.enum(FORBIDDEN_RISK_LEVELS).optional(),
    action: z.enum(FORBIDDEN_ACTIONS).optional(),
  };

  async function existingKeys(excludeId?: string): Promise<Map<string, string>> {
    const rows = await prisma.forbiddenWord.findMany({
      take: 20000,
      select: { id: true, word: true },
    });
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.id === excludeId) continue;
      map.set(normalizeForMatch(row.word), row.word);
    }
    return map;
  }

  interface CreateStats {
    created: number;
    duplicateSkipped: number;
    invalid: number;
    failed: number;
    invalidWords: string[];
    duplicateWords: string[];
  }

  async function createFromParsed(
    parsed: ParsedForbiddenWords,
    rule: {
      category?: string | null;
      enabled?: boolean;
      note?: string | null;
      riskLevel?: string;
      action?: string;
    },
    actorId: string,
  ): Promise<{ items: ReturnType<typeof serializeForbiddenWord>[]; stats: CreateStats }> {
    const existing = await existingKeys();
    const stats: CreateStats = {
      created: 0,
      duplicateSkipped: parsed.duplicateInInput,
      invalid: parsed.invalid.length,
      failed: 0,
      invalidWords: parsed.invalid.slice(0, 50),
      duplicateWords: [],
    };
    const items: ReturnType<typeof serializeForbiddenWord>[] = [];
    for (const word of parsed.words) {
      const key = normalizeForMatch(word);
      if (existing.has(key)) {
        stats.duplicateSkipped += 1;
        if (stats.duplicateWords.length < 50) stats.duplicateWords.push(existing.get(key) ?? word);
        continue;
      }
      try {
        const created = await prisma.forbiddenWord.create({
          data: {
            word,
            category: rule.category ?? null,
            enabled: rule.enabled ?? true,
            note: rule.note ?? null,
            riskLevel: rule.riskLevel ?? "MEDIUM",
            action: rule.action ?? "MANUAL_REVIEW",
            createdByUserId: actorId,
            updatedByUserId: actorId,
          },
        });
        existing.set(key, word);
        stats.created += 1;
        items.push(serializeForbiddenWord(created));
      } catch (error: any) {
        // 并发下唯一索引冲突按重复跳过，其余计失败，不中断整批。
        if (error?.code === "P2002") {
          stats.duplicateSkipped += 1;
          if (stats.duplicateWords.length < 50) stats.duplicateWords.push(word);
        } else {
          stats.failed += 1;
        }
      }
    }
    return { items, stats };
  }

  app.get("/v1/platform/forbidden-words", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.tenants.read");
    const query = z
      .object({
        q: z.string().trim().max(64).optional(),
        category: z.string().trim().max(60).optional(),
        enabled: z.enum(["true", "false"]).optional(),
        riskLevel: z.enum(FORBIDDEN_RISK_LEVELS).optional(),
        action: z.enum(FORBIDDEN_ACTIONS).optional(),
        page: z.coerce.number().int().min(1).max(100000).optional(),
        pageSize: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(req.query);
    const where = {
      ...(query.q ? { word: { contains: query.q.toLowerCase() } } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.enabled ? { enabled: query.enabled === "true" } : {}),
      ...(query.riskLevel ? { riskLevel: query.riskLevel } : {}),
      ...(query.action ? { action: query.action } : {}),
    };
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const [total, items, categoryRows] = await Promise.all([
      prisma.forbiddenWord.count({ where }),
      prisma.forbiddenWord.findMany({
        where,
        orderBy: [{ enabled: "desc" }, { createdAt: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.forbiddenWord.findMany({
        where: { category: { not: null } },
        select: { category: true },
        distinct: ["category"],
        take: 200,
      }),
    ]);
    return {
      items: items.map(serializeForbiddenWord),
      total,
      page,
      pageSize,
      categories: categoryRows.map((row) => row.category).filter(Boolean),
    };
  });

  const createBody = z
    .object({
      // word 兼容旧单条调用；text 为多行批量输入。两者都按分隔符拆分。
      word: z.string().max(100000).optional(),
      text: z.string().max(100000).optional(),
      splitBySpace: z.boolean().optional(),
      ...ruleFields,
    })
    .strict()
    .refine((value) => Boolean((value.text ?? value.word ?? "").trim()), "违禁词不能为空");

  app.post("/v1/platform/forbidden-words", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const body = createBody.parse(req.body);
    const parsed = parseForbiddenWords(body.text ?? body.word ?? "", body.splitBySpace ?? false);
    if (parsed.words.length === 0 && parsed.invalid.length === 0) {
      throw badRequest("违禁词不能为空");
    }
    // 单个添加且已存在（含等价写法）保持冲突提示；批量则统计跳过。
    if (parsed.words.length === 1 && parsed.invalid.length === 0 && parsed.duplicateInInput === 0) {
      const existing = await existingKeys();
      const dup = existing.get(normalizeForMatch(parsed.words[0]));
      if (dup) throw conflict(`违禁词「${dup}」已存在（拆字/标点等价写法视为同一词）`);
    }
    const { items, stats } = await createFromParsed(parsed, body, auth.user.id);
    await writePlatformAudit(prisma, auth.user.id, "forbidden_word.created", "ForbiddenWord", items[0]?.id ?? "batch", {
      words: items.map((item) => item.word).slice(0, 100),
      ...stats,
      category: body.category ?? null,
      riskLevel: body.riskLevel ?? "MEDIUM",
      action: body.action ?? "MANUAL_REVIEW",
    });
    return reply.code(201).send({ item: items[0] ?? null, items, stats });
  });

  app.post("/v1/platform/forbidden-words/import", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const body = z
      .object({
        content: z.string().min(1).max(500000),
        format: z.enum(["txt", "csv"]),
        splitBySpace: z.boolean().optional(),
        ...ruleFields,
      })
      .strict()
      .parse(req.body);
    const parsed = parseForbiddenWordImport(body.content, body.format, body.splitBySpace ?? false);
    const { items, stats } = await createFromParsed(parsed, body, auth.user.id);
    await writePlatformAudit(prisma, auth.user.id, "forbidden_word.imported", "ForbiddenWord", "import", {
      format: body.format,
      words: items.map((item) => item.word).slice(0, 100),
      ...stats,
      category: body.category ?? null,
    });
    return reply.code(201).send({ items, stats });
  });

  app.post("/v1/platform/forbidden-words/batch", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const body = z
      .object({
        ids: z.array(z.string().min(1).max(128)).min(1).max(1000),
        operation: z.enum(["delete", "enable", "disable"]),
      })
      .strict()
      .parse(req.body);
    const ids = [...new Set(body.ids)];
    const rows = await prisma.forbiddenWord.findMany({
      where: { id: { in: ids } },
      select: { id: true, word: true },
    });
    let affected = 0;
    if (body.operation === "delete") {
      const result = await prisma.forbiddenWord.deleteMany({ where: { id: { in: ids } } });
      affected = result.count;
    } else {
      const result = await prisma.forbiddenWord.updateMany({
        where: { id: { in: ids } },
        data: { enabled: body.operation === "enable", updatedByUserId: auth.user.id },
      });
      affected = result.count;
    }
    await writePlatformAudit(prisma, auth.user.id, `forbidden_word.batch_${body.operation}`, "ForbiddenWord", "batch", {
      ids,
      words: rows.map((row) => row.word).slice(0, 100),
      affected,
    });
    return { ok: true, operation: body.operation, affected, missing: ids.length - rows.length };
  });

  app.get("/v1/platform/forbidden-words/:id/hits", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.tenants.read");
    const { id } = idParam.parse(req.params);
    const wordRow = await prisma.forbiddenWord.findUnique({ where: { id } });
    if (!wordRow) throw notFound("违禁词不存在");
    const applications = await prisma.merchantApplication.findMany({
      where: { matchedForbiddenWords: { not: Prisma.JsonNull } },
      orderBy: { createdAt: "desc" },
      take: 1000,
      select: {
        id: true, tenantId: true, name: true, status: true,
        matchedForbiddenWords: true, createdAt: true,
      },
    });
    const hits = applications
      .flatMap((application: any) => {
        const matched = Array.isArray(application.matchedForbiddenWords)
          ? application.matchedForbiddenWords
          : [];
        return matched
          .filter((hit: any) => hit?.word === wordRow.word)
          .map((hit: any) => ({
            applicationId: application.id,
            tenantId: application.tenantId,
            applicationName: application.name,
            applicationStatus: application.status,
            field: hit.field ?? null,
            action: hit.action ?? wordRow.action,
            createdAt: application.createdAt,
          }));
      })
      .slice(0, 100);
    return { word: serializeForbiddenWord(wordRow), hits, total: hits.length };
  });

  app.patch("/v1/platform/forbidden-words/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ word: z.string().trim().min(1).max(64).optional(), ...ruleFields })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一项配置")
      .parse(req.body);
    const existing = await prisma.forbiddenWord.findUnique({ where: { id } });
    if (!existing) throw notFound("违禁词不存在");
    let word: string | undefined;
    if (body.word !== undefined) {
      if (/[,，、;；\r\n]/.test(body.word)) {
        throw badRequest("单个违禁词不能包含逗号、顿号、分号或换行；批量添加请用添加框粘贴多个关键词");
      }
      word = normalizeForbiddenWord(body.word);
      if (word !== existing.word) {
        const keys = await existingKeys(id);
        const dup = keys.get(normalizeForMatch(word));
        if (dup) throw conflict(`违禁词「${dup}」已存在（拆字/标点等价写法视为同一词）`);
      }
    }
    const updated = await prisma.forbiddenWord.update({
      where: { id },
      data: {
        word,
        category: body.category,
        enabled: body.enabled,
        note: body.note,
        riskLevel: body.riskLevel,
        action: body.action,
        updatedByUserId: auth.user.id,
      },
    });
    await writePlatformAudit(prisma, auth.user.id, "forbidden_word.updated", "ForbiddenWord", id, {
      word: updated.word, enabled: updated.enabled,
      riskLevel: updated.riskLevel, action: updated.action,
      fields: Object.keys(body),
    });
    return { item: serializeForbiddenWord(updated) };
  });

  app.delete("/v1/platform/forbidden-words/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const { id } = idParam.parse(req.params);
    const existing = await prisma.forbiddenWord.findUnique({ where: { id } });
    if (!existing) throw notFound("违禁词不存在");
    await prisma.forbiddenWord.delete({ where: { id } });
    await writePlatformAudit(prisma, auth.user.id, "forbidden_word.deleted", "ForbiddenWord", id, {
      word: existing.word,
      note: "仅影响之后提交的商家申请，已转人工的命中记录保留",
    });
    return { ok: true, id };
  });
}
