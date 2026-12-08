/**
 * Codificação JSON sem perdas do estado do domínio: Money (centavos BigInt),
 * Map, Set e bigint viram objetos marcados e voltam exatamente iguais.
 */
import { Money } from './money.ts';

export function encode(v: unknown): unknown {
  if (v instanceof Money) return { $m: v.cents.toString(), c: v.currency };
  if (typeof v === 'bigint') return { $b: v.toString() };
  if (v instanceof Map) return { $map: [...v].map(([k, x]) => [encode(k), encode(x)]) };
  if (v instanceof Set) return { $set: [...v].map(encode) };
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = encode(x);
    return o;
  }
  return v;
}

export function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('$m' in o) return Money.fromCents(BigInt(o.$m as string), o.c as string);
    if ('$b' in o) return BigInt(o.$b as string);
    if ('$map' in o) return new Map((o.$map as unknown[][]).map(([k, x]) => [decode(k), decode(x)]));
    if ('$set' in o) return new Set((o.$set as unknown[]).map(decode));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = decode(x);
    return out;
  }
  return v;
}
