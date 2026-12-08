/**
 * Rotina do CDI: busca no Banco Central uma vez por dia útil e tenta de novo enquanto
 * estiver desatualizado (a cada hora), sem depender de alguém abrir o app.
 *
 * Uso avulso (cron): node --import tsx packages/server/src/cdi-job.ts ./data/cdi.json
 */
import { BcbSgsSource, cdiStatus, date, isBusinessDay, syncCdi, type CdiSource, type CdiStore } from '../../domain/src/index.ts';
import { todaySaoPaulo } from './http.ts';
import { FileCdiStore } from './store.ts';

export const HISTORY_START = date('2024-01-02');

/** Decide se deve buscar agora: dia útil após as 9h (horário de Brasília) e ainda sem o dado esperado. */
export async function shouldSync(store: CdiStore, now = new Date()): Promise<boolean> {
  const today = todaySaoPaulo(now);
  const { series, meta } = await store.load();
  const st = cdiStatus(series, meta, today);
  if (st.state === 'empty') return true;
  const hourSp = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(now));
  const missingYesterday = !st.lastDate || st.lastDate < st.expected;
  const recentAttempt = meta.lastAttemptAt && now.getTime() - Date.parse(meta.lastAttemptAt) < 55 * 60e3;
  if (recentAttempt) return false;
  if (st.state === 'stale') return true; // atrasado: tenta toda hora até voltar
  return isBusinessDay(today) && hourSp >= 9 && missingYesterday;
}

export async function runCdiJob(store: CdiStore, source: CdiSource = new BcbSgsSource(), now = new Date()) {
  return syncCdi(store, source, todaySaoPaulo(now), { startIfEmpty: HISTORY_START, now: () => now });
}

/** Agendador dentro do servidor: confere a cada 15 minutos. */
export function startCdiScheduler(store: CdiStore, source: CdiSource = new BcbSgsSource(), log = console.log) {
  const tick = async () => {
    try {
      if (await shouldSync(store)) {
        const r = await runCdiJob(store, source);
        log(r.ok ? `CDI atualizado até ${r.status.lastDate} (+${r.added})` : `CDI não atualizado: ${r.error}`);
      }
    } catch (e) {
      log(`Rotina do CDI falhou: ${(e as Error).message}`);
    }
  };
  void tick();
  return setInterval(tick, 15 * 60e3);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = new FileCdiStore(process.argv[2] ?? './data/cdi.json');
  runCdiJob(store).then((r) => {
    console.log(r.ok ? `ok: até ${r.status.lastDate}, ${r.added} novos` : `falhou: ${r.error}`);
    process.exitCode = r.ok ? 0 : 1;
  });
}
