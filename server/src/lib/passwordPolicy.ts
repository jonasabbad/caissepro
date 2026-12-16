import { z } from 'zod';

/**
 * One rule for every new or changed password (CP-30, owner decision D3): at least 10 characters, and not one of the
 * passwords people use most (French, English and Arabic-keyboard habits, digits, keyboard rows). Passwords set before
 * the rule keep working until they are changed.
 */
export const MIN_PASSWORD_LENGTH = 10;

const COMMON = new Set(
  `password password1 password12 password123 password1234 passw0rd motdepasse motdepasse1 motdepasse12 motdepasse123
  azerty azertyuiop azerty123 azerty1234 azertyuiop1 qwerty qwertyuiop qwerty123 qwerty1234 qwertyuiop1 abc123 abcdef
  abcdefgh abcdefghij abcd1234 abcdef123 abcdefg123 a1b2c3d4e5 iloveyou iloveyou1 jetaime jetaime123 soleil soleil123
  bonjour bonjour123 marseille marseille13 morocco maroc maroc123 maroc2024 maroc2025 maroc2026 casablanca rabat
  marrakech admin admin123 admin1234 administrator welcome welcome1 welcome123 letmein letmein123 monkey dragon
  football football1 sunshine princess master master123 secret secret123 changeme changeme123 caissepro caissepro1
  caissepro123 caisse caisse123 magasin magasin123 boutique boutique123 telephone telephone123 samsung samsung123
  iphone iphone123 bismillah allahakbar loveyou12 test1234 test12345 testtest
  1234567890 0123456789 12345678901 123456789012 0987654321 1111111111 0000000000 1212121212 1122334455 9876543210`
    .split(/\s+/)
    .filter(Boolean),
);

/** Null when the password is acceptable, otherwise the French message shown to the user. */
export function passwordProblem(pw: string): string | null {
  if (pw.length < MIN_PASSWORD_LENGTH) return `Le mot de passe doit contenir au moins ${MIN_PASSWORD_LENGTH} caractères`;
  const low = pw.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(low) || /^\d+$/.test(low) && isRun(low)) return 'Ce mot de passe est trop courant : choisissez-en un autre';
  return null;
}

/** 1234567890, 9876543210…: digits that only go up or down by one. */
function isRun(d: string) {
  let up = true;
  let down = true;
  for (let i = 1; i < d.length; i++) {
    const diff = (Number(d[i]) - Number(d[i - 1]) + 10) % 10;
    if (diff !== 1) up = false;
    if (diff !== 9) down = false;
  }
  return up || down;
}

/** Zod field for a new password; `max` keeps bcrypt's 72-byte limit out of reach of surprises. */
export const newPassword = z
  .string()
  .max(100)
  .superRefine((pw, ctx) => {
    const problem = passwordProblem(pw);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });
