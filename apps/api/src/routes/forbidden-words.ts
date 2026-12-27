import type { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  assertCsrf,
  requirePlatformPermission,
  requireUser,
  writePlatformAudit,
} from "../auth.js";
import { conflict, notFound } from "../errors.js";
import {
  normalizeForbiddenWord,
  normalizeForMatch,
  serializeForbiddenWord,
} from "../forbidden-word-service.js";

/**
 * 违禁词总部后台 CRUD：仅平台管理员（platform.tenants.read 读、
 * platform.tenants.manage 写），分站/商家管理员无权查看或修改词表。
 * 商家申请命中任一启用词时不自动通过、转人工审核（见 business-center）。
 * 停用/删除只影响之后的申请，已转人工的申请命中记录保留供核对。
 */
export function registerForbiddenWordRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  const idParam = z.object({ id: z.string().min(1).max(128) });
  const wordFields = {
    word: z.string().trim().min(1).max(64),
    category: z.string().trim().max(60).nullable().optional(),
    enabled: z.boolean().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  };

  async function assertUniqueWord(word: string, excludeId?: string): Promise<void> {
    const rows = await prisma.forbiddenWord.findMany({ take: 5000, select: { id: true, word: true } });
    const key = normalizeForMatch(word);
    const dup = rows.find((row) => row.id !== excludeId && normalizeForMatch(row.word) === key);
    if (dup) throw conflict(`违禁词「${dup.word}」已存在（拆字/标点等价写法视为同一词）`);
  }

  app.get("/v1/platform/forbidden-words", async (req) => {
    const auth = await requireUser(req, prisma);
    requirePlatformPermission(auth, "platform.tenants.read");
    const query = z
      .object({
        q: z.string().trim().max(64).optional(),
        enabled: z.enum(["true", "false"]).optional(),
      })
      .parse(req.query);
    const items = await prisma.forbiddenWord.findMany({
      where: {
        ...(query.q ? { word: { contains: query.q.toLowerCase() } } : {}),
        ...(query.enabled ? { enabled: query.enabled === "true" } : {}),
      },
      orderBy: [{ enabled: "desc" }, { createdAt: "asc" }],
      take: 1000,
    });
    return { items: items.map(serializeForbiddenWord), total: items.length };
  });

  app.post("/v1/platform/forbidden-words", async (req, reply) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const body = z.object(wordFields).strict().parse(req.body);
    const word = normalizeForbiddenWord(body.word);
    await assertUniqueWord(word);
    const created = await prisma.forbiddenWord.create({
      data: {
        word,
        category: body.category ?? null,
        enabled: body.enabled ?? true,
        note: body.note ?? null,
        createdByUserId: auth.user.id,
        updatedByUserId: auth.user.id,
      },
    });
    await writePlatformAudit(prisma, auth.user.id, "forbidden_word.created", "ForbiddenWord", created.id, {
      word, enabled: created.enabled, category: created.category,
    });
    return reply.code(201).send({ item: serializeForbiddenWord(created) });
  });

  app.patch("/v1/platform/forbidden-words/:id", async (req) => {
    const auth = await requireUser(req, prisma);
    assertCsrf(req, auth);
    requirePlatformPermission(auth, "platform.tenants.manage");
    const { id } = idParam.parse(req.params);
    const body = z
      .object({ ...wordFields, word: wordFields.word.optional() })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "至少提供一项配置")
      .parse(req.body);
    const existing = await prisma.forbiddenWord.findUnique({ where: { id } });
    if (!existing) throw notFound("违禁词不存在");
    const word = body.word !== undefined ? normalizeForbiddenWord(body.word) : undefined;
    if (word !== undefined && word !== existing.word) await assertUniqueWord(word, id);
    const updated = await prisma.forbiddenWord.update({
      where: { id },
      data: {
        word,
        category: body.category,
        enabled: body.enabled,
        note: body.note,
        updatedByUserId: auth.user.id,
      },
    });
    await writePlatformAudit(prisma, auth.user.id, "forbidden_word.updated", "ForbiddenWord", id, {
      word: updated.word, enabled: updated.enabled, fields: Object.keys(body),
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
