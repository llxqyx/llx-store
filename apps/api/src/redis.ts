import { Redis } from "ioredis";

export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    lazyConnect: true,
    enableReadyCheck: true,
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
  });
}

export async function checkRedis(redis: Redis): Promise<void> {
  if (redis.status === "wait") {
    await redis.connect();
  }
  const response = await redis.ping();
  if (response !== "PONG") {
    throw new Error("Redis ping failed");
  }
}
