// This file is seeded by netscript init and replaced by Prisma generation.

export class PrismaClient {
  constructor(_options?: unknown) {}

  async $disconnect(): Promise<void> {}

  async $queryRaw(..._args: unknown[]): Promise<unknown> {
    throw new Error(
      'Prisma client is not generated. Run netscript db generate before using this service.',
    );
  }

  async $queryRawUnsafe(_query: string): Promise<unknown> {
    throw new Error(
      'Prisma client is not generated. Run netscript db generate before using this service.',
    );
  }
}

export default PrismaClient;
