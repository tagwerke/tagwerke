// Spending a second factor: a TOTP code or a backup code, each usable exactly once.
//
// Checking a code is not enough. A TOTP code stays valid for its ±1-step window (~90 s), so a code
// seen over a shoulder or captured in transit could be replayed; and a backup code checked by
// read → verify → write could be spent twice by two requests racing between the read and the write.
// Each function here therefore ends in ONE conditional UPDATE that only one caller can win, and
// reports success only to that caller.
//
// Used by sign-in and by step-up (sudo), so a code spent on one cannot then be spent on the other.

import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { consumeBackupCode, totpStep } from '../lib/totp.ts';

/** Accept `code` as this user's TOTP code only if it is valid AND for a later time step than the
 *  last one accepted. Records the step in the same statement. */
export async function redeemTotp(userId: string, secretB32: string, code: string): Promise<boolean> {
  const step = totpStep(secretB32, code);
  if (step === null) return false;
  const won = await db
    .update(schema.users)
    .set({ totpLastStep: step })
    .where(
      and(
        eq(schema.users.id, userId),
        or(isNull(schema.users.totpLastStep), lt(schema.users.totpLastStep, step)),
      ),
    )
    .returning({ id: schema.users.id });
  return won.length > 0;
}

/** Spend one backup code. `hashes` is the list as read with the user row; the write only lands if
 *  the stored list is still exactly that, so a concurrent spend of the same code loses. */
export async function redeemBackupCode(userId: string, hashes: string[] | null, code: string): Promise<boolean> {
  if (!hashes?.length) return false;
  const remaining = await consumeBackupCode(hashes, code);
  if (!remaining) return false;
  const won = await db
    .update(schema.users)
    .set({ backupCodes: remaining })
    .where(
      and(
        eq(schema.users.id, userId),
        sql`${schema.users.backupCodes} = ${JSON.stringify(hashes)}::jsonb`,
      ),
    )
    .returning({ id: schema.users.id });
  return won.length > 0;
}
