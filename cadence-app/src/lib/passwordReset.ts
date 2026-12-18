import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { sql } from '@/lib/db';
import { hitLimit } from '@/lib/usage';
import { AuthError, normalizeEmail, validateNewPassword, type AuthedUser } from '@/lib/credentials';
import { GRIEVANCE_EMAIL } from '@/lib/legal';

const CODE_MINUTES = 15;
const MAX_GUESSES = 5; // per code

// Created on first use (additive, idempotent) so no manual migration step is needed on deploy.
// Only the reset flow writes session_version; everything else reads it in a way that
// tolerates the column not existing yet (see sessionVersionOf in credentials.ts).
let ready: Promise<unknown> | null = null;
function ensureResetSchema() {
  if (!ready) {
    ready = (async () => {
      await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version int NOT NULL DEFAULT 0`;
      await sql`CREATE TABLE IF NOT EXISTS password_resets (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        code_hash text NOT NULL,
        expires_at timestamptz NOT NULL,
        guesses int NOT NULL DEFAULT 0)`;
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// Six digits are trivial to brute-force from a plain hash, so the hash is keyed with the server secret.
function hashCode(userId: string, code: string) {
  return createHmac('sha256', process.env.NEXTAUTH_SECRET!).update(`password-reset:${userId}:${code}`).digest('hex');
}

export const resetConfigured = () => !!process.env.RESEND_API_KEY && !!process.env.NEXTAUTH_SECRET;

async function sendCode(to: string, code: string) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || 'Cadence <no-reply@buildc3.tech>',
      to: [to],
      reply_to: GRIEVANCE_EMAIL,
      subject: 'Your Cadence password reset code',
      text: `Your Cadence password reset code is ${code}\n\nEnter it in the app to choose a new password. It works once and expires in ${CODE_MINUTES} minutes.\n\nIf you didn't ask for this, you can ignore this email. Your password hasn't changed. Never share this code with anyone.`,
      html: `<div style="font-family:Helvetica,Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#2B2320">
<p style="font-size:16px;margin:0 0 16px">Your Cadence password reset code is</p>
<p style="font-size:34px;font-weight:700;letter-spacing:6px;margin:0 0 16px;color:#DB5338">${code}</p>
<p style="font-size:14px;line-height:1.5;margin:0 0 12px">Enter it in the app to choose a new password. It works once and expires in ${CODE_MINUTES} minutes.</p>
<p style="font-size:13px;line-height:1.5;margin:0;color:#8A7E73">If you didn't ask for this, you can ignore this email. Your password hasn't changed. Never share this code with anyone.</p>
</div>`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Resend responded ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

// Succeeds silently when there is no such account, so the caller can't tell the difference.
export async function requestReset(rawEmail: unknown) {
  const email = normalizeEmail(rawEmail);
  if (!(await hitLimit(`reset-request:${email}`, 5, 3600))) {
    throw new AuthError('Too many codes requested. Please try again in an hour.');
  }
  const users = await sql`SELECT id, email FROM users WHERE lower(email) = ${email}`;
  if (users.length === 0) return;
  const { id } = users[0] as { id: string };

  await ensureResetSchema();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  // One live code per account: a new request replaces the previous code.
  await sql`
    INSERT INTO password_resets (user_id, code_hash, expires_at, guesses)
    VALUES (${id}, ${hashCode(id, code)}, now() + ${CODE_MINUTES} * interval '1 minute', 0)
    ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, guesses = 0`;
  await sendCode(email, code);
}

export async function confirmReset(rawEmail: unknown, rawCode: unknown, password: unknown): Promise<AuthedUser> {
  const email = normalizeEmail(rawEmail);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(code)) throw new AuthError('Enter the 6-digit code from the email');
  // Checked before the code, so a too-short password doesn't use up a guess.
  const newPassword = validateNewPassword(password);

  const bad = new AuthError('That code is wrong or has expired. Check it, or request a new one.');
  await ensureResetSchema();
  const users = await sql`SELECT id FROM users WHERE lower(email) = ${email}`;
  if (users.length === 0) throw bad;
  const { id } = users[0] as { id: string };

  // Count the guess before comparing, in one statement, so parallel requests can't get extra tries.
  const rows = await sql`
    UPDATE password_resets SET guesses = guesses + 1
    WHERE user_id = ${id} AND expires_at > now() AND guesses < ${MAX_GUESSES}
    RETURNING code_hash`;
  if (rows.length === 0) throw bad;
  const codeHash = hashCode(id, code);
  if (!timingSafeEqual(Buffer.from(codeHash), Buffer.from(rows[0].code_hash as string))) throw bad;

  const passwordHash = await bcrypt.hash(newPassword, 12);
  // Use up the code and change the password together. Raising session_version signs out every old session.
  const updated = await sql`
    WITH used AS (DELETE FROM password_resets WHERE user_id = ${id} AND code_hash = ${codeHash} RETURNING user_id)
    UPDATE users SET password_hash = ${passwordHash}, session_version = session_version + 1
    FROM used WHERE users.id = used.user_id
    RETURNING users.id, users.email, users.name, users.session_version`;
  if (updated.length === 0) throw bad;
  const u = updated[0];
  return { id: u.id, email: u.email, name: u.name, plan: 'free', sessionVersion: u.session_version };
}
