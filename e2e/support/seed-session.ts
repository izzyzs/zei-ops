import { PrismaClient } from "@prisma/client";
import { accessToken } from "./admin-api";
import { env, robot } from "./env";

/**
 * Puts the test robot's sessions in the app's own session table, the way the
 * app stores them after Shopify's token exchange: an offline session (for
 * background jobs) and an online one for the robot (for its staff name).
 * Both carry the app's own Admin API token for the dev store, from the client
 * credentials grant, so every Admin API call the app makes during a test is
 * real. Only for an app the tests started themselves (E2E_SEED_SESSION=1),
 * whose database they can reach.
 */
export async function seedRobotSessions(): Promise<void> {
  const shop = env.shop();
  const { token, scope } = await accessToken();
  const expires = new Date(Date.now() + 23 * 3600 * 1000);
  const prisma = new PrismaClient();
  try {
    const common = { shop, state: "", scope, accessToken: token, expires };
    await prisma.session.upsert({
      where: { id: `offline_${shop}` },
      create: { id: `offline_${shop}`, isOnline: false, ...common },
      update: { isOnline: false, ...common },
    });
    const online = {
      isOnline: true,
      ...common,
      userId: BigInt(robot.userId),
      firstName: robot.firstName,
      lastName: robot.lastName,
      email: robot.email,
      accountOwner: false,
      locale: "en",
      collaborator: false,
      emailVerified: true,
    };
    const id = `${shop}_${robot.userId}`;
    await prisma.session.upsert({ where: { id }, create: { id, ...online }, update: online });
  } finally {
    await prisma.$disconnect();
  }
}
