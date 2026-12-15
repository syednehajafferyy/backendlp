import type { PrismaClient, RefreshToken } from '@prisma/client';

export interface RotateTokenParams {
  readonly existingTokenId: string;
  readonly userId: string;
  readonly familyId: string;
  readonly nextTokenHash: string;
  readonly nextExpiresAt: Date;
}

export type RotateTokenResult =
  | { readonly rotated: true; readonly nextToken: RefreshToken }
  | { readonly rotated: false; readonly reuseDetected: true };

export function createRefreshTokenModel(prisma: PrismaClient) {
  return {
    async create(params: {
      readonly tokenHash: string;
      readonly familyId: string;
      readonly userId: string;
      readonly expiresAt: Date;
    }): Promise<RefreshToken> {
      return prisma.refreshToken.create({
        data: {
          tokenHash: params.tokenHash,
          familyId: params.familyId,
          userId: params.userId,
          expiresAt: params.expiresAt,
        },
      });
    },

    async findByTokenHash(tokenHash: string): Promise<RefreshToken | null> {
      return prisma.refreshToken.findUnique({
        where: { tokenHash },
      });
    },

    /**
     * Atomic compare-and-swap rotation: revokes the current token ONLY if still active.
     * If already revoked (concurrent replay or token theft), revokes the entire token family.
     */
    async rotateAtomically(params: RotateTokenParams): Promise<RotateTokenResult> {
      return prisma.$transaction(async (tx) => {
        const now = new Date();
        const revoked = await tx.refreshToken.updateMany({
          where: {
            id: params.existingTokenId,
            revokedAt: null,
          },
          data: {
            revokedAt: now,
          },
        });

        if (revoked.count === 0) {
          await tx.refreshToken.updateMany({
            where: {
              userId: params.userId,
              familyId: params.familyId,
              revokedAt: null,
            },
            data: {
              revokedAt: now,
            },
          });
          return { rotated: false, reuseDetected: true };
        }

        const nextToken = await tx.refreshToken.create({
          data: {
            tokenHash: params.nextTokenHash,
            familyId: params.familyId,
            userId: params.userId,
            expiresAt: params.nextExpiresAt,
          },
        });

        await tx.refreshToken.update({
          where: { id: params.existingTokenId },
          data: { replacedByTokenId: nextToken.id },
        });

        return { rotated: true, nextToken };
      });
    },

    async revokeByTokenHash(tokenHash: string): Promise<number> {
      const result = await prisma.refreshToken.updateMany({
        where: { tokenHash, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return result.count;
    },

    async revokeFamily(userId: string, familyId: string): Promise<number> {
      const result = await prisma.refreshToken.updateMany({
        where: { userId, familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return result.count;
    },
  };
}

export type RefreshTokenModel = ReturnType<typeof createRefreshTokenModel>;

