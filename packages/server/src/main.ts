/**
 * Servidor do Prumo.
 *   PORT=8080 APP_URL=https://seu.dominio DATA_DIR=./data node --import tsx packages/server/src/main.ts
 * E-mails de recuperação: configure um Mailer real (SMTP/serviço); por padrão, imprime no log.
 */
import { buildServer } from './http.ts';
import { AuthService, FinanceService, type Mailer } from './service.ts';
import { FileAuthStore, FileCdiStore, FileFinanceStore } from './store.ts';
import { startCdiScheduler } from './cdi-job.ts';

const dataDir = process.env.DATA_DIR ?? './data';
const cdi = new FileCdiStore(`${dataDir}/cdi.json`);
const finance = new FileFinanceStore(`${dataDir}/households`);
// Produção com vários servidores: implemente AuthStore em Postgres (tabelas da migração 002).
const authStore = new FileAuthStore(`${dataDir}/auth.json`);
const mailer: Mailer = { send: async (to, subject, text) => console.log(`[e-mail para ${to}] ${subject}\n${text}`) };
const auth = new AuthService(authStore, finance, mailer, { appUrl: process.env.APP_URL ?? 'http://localhost:8080' });
const server = buildServer(auth, new FinanceService(finance, cdi), cdi, { secureCookie: process.env.INSECURE_COOKIE !== '1' });
startCdiScheduler(cdi);
server.listen(Number(process.env.PORT ?? 8080), () => console.log(`Prumo na porta ${process.env.PORT ?? 8080}`));
