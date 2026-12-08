/**
 * Senhas e tokens. Só node:crypto.
 * - Senha: scrypt (N=2^15, r=8, p=1), sal aleatório de 16 bytes, chave de 64 bytes,
 *   gravada como "scrypt$N$r$p$sal$hash" (base64url). Comparação em tempo constante.
 * - Tokens (sessão, recuperação): 32 bytes aleatórios; no banco só o SHA-256.
 */
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((res, rej) => scryptCb(pw.normalize('NFKC'), salt, len, opts, (e, k) => (e ? rej(e) : res(k))));

export const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keyLen: 64 };

export async function hashPassword(pw: string, params = SCRYPT): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, params.keyLen, { N: params.N, r: params.r, p: params.p, maxmem: 128 * params.N * params.r * 2 });
  return ['scrypt', params.N, params.r, params.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(pw: string, stored: string): Promise<{ ok: boolean; needsRehash: boolean }> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return { ok: false, needsRehash: false };
  const expected = Buffer.from(hash, 'base64url');
  const N = Number(n), R = Number(r), P = Number(p);
  const key = await scrypt(pw, Buffer.from(salt, 'base64url'), expected.length, { N, r: R, p: P, maxmem: 128 * N * R * 2 });
  const ok = key.length === expected.length && timingSafeEqual(key, expected);
  return { ok, needsRehash: ok && (N !== SCRYPT.N || R !== SCRYPT.r || P !== SCRYPT.p) };
}

/** Hash fixo para gastar o mesmo tempo quando o e-mail não existe (não revela quem tem conta). */
let dummy: Promise<string> | undefined;
export const dummyHash = () => (dummy ??= hashPassword('senha-inexistente-' + randomBytes(8).toString('hex')));

export function newToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: sha256(token) };
}

export function sha256(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

export function normalizeEmail(e: string): string {
  return (e ?? '').trim().toLowerCase();
}

export function validEmail(e: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 254;
}

/** Regras de senha: ao menos 8 caracteres, com letra e número, diferente do e-mail. */
export function passwordProblem(pw: string, email?: string): string | null {
  if (typeof pw !== 'string' || pw.length < 8) return 'A senha precisa ter pelo menos 8 caracteres';
  if (pw.length > 200) return 'Senha longa demais';
  if (!/[A-Za-zÀ-ÿ]/.test(pw) || !/\d/.test(pw)) return 'Use letras e números na senha';
  if (/^(.)\1+$/.test(pw)) return 'Senha fácil demais';
  if (email && pw.toLowerCase() === normalizeEmail(email)) return 'A senha não pode ser o e-mail';
  return null;
}
