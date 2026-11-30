import 'dotenv/config';
import { Command } from 'commander';
import { positiveInteger } from './config.js';
import { getMail, listMail, mailboxInfo, withMailbox } from './mail.js';
import { DateTime } from 'luxon';
import { parseSince } from './classify.js';
import { readCollection, writeDryRun } from './dry-run.js';
import { auditForwards, collectForwards, type ForwardCache } from './forward-audit.js';
import { readFile } from 'node:fs/promises';
import {
  loginGoogle,
  createGoogleAuth,
  readGoogleAuth,
  writeGoogleAuth,
  DEFAULT_AUTH_FILE,
} from './google-auth.js';
import { readSelection } from './selection.js';
import { exportIcs } from './ics.js';
import {
  GoogleCalendar,
  GoogleReauthorizationError,
  syncCalendarToFile,
} from './google-calendar.js';
import { Store, calendarTarget } from './db/store.js';
import { mergeMessages, sourceScope, mailLabel } from './domain/mail.js';
import {
  collectYahoo,
  yahooAccount,
  normalizeYahooCache,
  selectYahooMailbox,
} from './sources/yahoo.js';
import { DrizzleQueryError } from 'drizzle-orm';

async function withTracking<T>(enabled: boolean, action: (store?: Store) => Promise<T>) {
  if (!enabled) return action();
  const store = new Store();
  let unlock: (() => Promise<void>) | undefined;
  try {
    unlock = await store.lock('calendar-db:maintenance', true);
    return await action(store);
  } catch (error) {
    if (
      error instanceof DrizzleQueryError ||
      /^[0-9A-Z]{5}$/.test(String((error as { code?: string })?.code ?? ''))
    )
      throw new Error('DBへの読み書きに失敗しました。接続とマイグレーションを確認してください。');
    throw error;
  } finally {
    try {
      await unlock?.();
    } finally {
      await store.close();
    }
  }
}
const mailAccount = yahooAccount;

const program = new Command()
  .name('yahoo-mail')
  .description('Yahoo! JAPANメールの予定抽出・Googleカレンダー登録・ICS出力')
  .version('0.1.0');
let showMailDetails = true;
program.hook('preAction', (_program, command) => {
  showMailDetails = command.opts().mailDetails !== false;
});

const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

program
  .command('check')
  .description('接続とメールボックス情報を確認')
  .option('--mailbox <name>', 'メールボックス名')
  .action(async (options) =>
    withMailbox(options.mailbox, async (client) => output(mailboxInfo(client))),
  );

program
  .command('list')
  .description('最新メールの一覧を取得（本文は取得しない）')
  .option('--mailbox <name>', 'メールボックス名')
  .option('--limit <number>', '最大件数（受信順の新しいものから）', positiveInteger, 10)
  .action(async (options) =>
    withMailbox(options.mailbox, async (client) => {
      output({ ...mailboxInfo(client), messages: await listMail(client, options.limit) });
    }),
  );

program
  .command('show')
  .description('UIDを指定してメール本文・添付情報を取得')
  .argument('<uid>', 'listで確認したUID', positiveInteger)
  .option('--mailbox <name>', 'メールボックス名')
  .option('--max-bytes <number>', 'メール1件の最大取得バイト数', positiveInteger, 10 * 1024 * 1024)
  .action(async (uid, options) =>
    withMailbox(options.mailbox, async (client) => {
      output({ ...mailboxInfo(client), message: await getMail(client, uid, options.maxBytes) });
    }),
  );

program
  .command('inspect')
  .description('最新メールの一覧を取得後、各メールの本文を順に取得')
  .option('--mailbox <name>', 'メールボックス名')
  .option('--limit <number>', '最大件数', positiveInteger, 3)
  .option('--max-bytes <number>', 'メール1件の最大取得バイト数', positiveInteger, 10 * 1024 * 1024)
  .action(async (options) =>
    withMailbox(options.mailbox, async (client) => {
      const messages = await listMail(client, options.limit);
      output({ ...mailboxInfo(client), messages });
      for (const message of messages) {
        output({
          ...mailboxInfo(client),
          message: await getMail(client, message.uid, options.maxBytes),
        });
      }
    }),
  );

program
  .command('dry-run')
  .description('指定受信日以降のメールを選別し、登録候補と判定理由を保存（カレンダー書き込みなし）')
  .option(
    '--since <date>',
    '受信開始日 YYYY-MM-DD（日本時間）',
    DateTime.now().setZone('Asia/Tokyo').minus({ months: 1 }).startOf('month').toISODate()!,
  )
  .option('--mailbox <names...>', '選別対象フォルダー（複数指定可・省略時INBOX）')
  .option('--max-bytes <number>', 'メール1件の最大取得バイト数', positiveInteger, 10 * 1024 * 1024)
  .option('--output-dir <directory>', '個人情報を含むレポートの保存先', 'reports')
  .option('--from-cache <file>', '取得済みmail-cache.jsonで再判定（メール接続なし）')
  .option(
    '--existing-events <file>',
    '既存Google予定のJSONスナップショットで重複照合（省略時は未確認）',
  )
  .option('--ollama-model <name>', 'ローカルOllamaで文脈を再判定（実験機能・モデル指定必須）')
  .option('--retry-reviews', 'LLM出力上限等で保存した要確認結果を再推論する', false)
  .option(
    '--llm-budget-seconds <seconds>',
    '新規LLM判定を開始できる実行時間（秒）',
    positiveInteger,
  )
  .option('--no-mail-details', 'コンソールにメールや予定の詳細を表示しない')
  .option('--database', 'PostgreSQLへ進捗・抽出結果を保存（既定で有効）', true)
  .option('--no-database', 'DBを使わずJSONのみ保存')
  .action(async (options) =>
    withTracking(options.database, async (store) => {
      if (options.llmBudgetSeconds && (!store || !options.ollamaModel))
        throw new Error('--llm-budget-seconds にはDBとOllamaが必要です。');
      const llmDeadline = options.llmBudgetSeconds
        ? Date.now() + options.llmBudgetSeconds * 1000
        : undefined;
      const unlock = await store?.lock(`mail:${mailAccount().provider}:${mailAccount().key}`);
      let runId: number | undefined;
      try {
        runId = await store?.startRun('mail', `${mailAccount().provider}:${mailAccount().key}`);
        const since = parseSince(options.since);
        const collection = options.fromCache
          ? selectYahooMailbox(
              normalizeYahooCache(await readCollection(options.fromCache, since), mailAccount()),
              options.mailbox,
            )
          : await collectYahoo(
              since,
              options.outputDir,
              options.maxBytes,
              options.mailbox,
              store,
              options.mailDetails,
            );
        if (store && options.fromCache) {
          collection.messages = mergeMessages(collection.messages);
          const scopes = new Map(
            collection.messages.map((m) => [sourceScope(m.source!), m.source!]),
          );
          for (const [scope, source] of scopes) {
            await store.ensureMailbox(scope, {
              mailbox: source.name,
              uidValidity: source.generation ?? '',
              since: collection.since,
              source,
            });
            const messages = collection.messages.filter((m) => sourceScope(m.source!) === scope);
            for (const mail of messages) await store.saveMail(scope, mail);
            await store.completeScan(
              scope,
              { lastMessageId: messages.at(-1)?.source?.messageId },
              collection.complete,
            );
          }
        }
        const report = await writeDryRun(
          collection,
          options.outputDir,
          options.existingEvents,
          new Date(),
          options.ollamaModel,
          store,
          { retryReviews: options.retryReviews, mailDetails: options.mailDetails, llmDeadline },
        );
        const paused = report.remainingLlm > 0 && collection.complete && report.summary.error === 0;
        output({
          mode: report.mode,
          complete: report.complete,
          paused,
          remainingLlm: report.remainingLlm,
          calendarWrites: 0,
          calendarDuplicateCheck: report.calendarDuplicateCheck,
          summary: {
            checked: report.summary.scanned,
            register: report.summary.register,
            doNotRegister: report.summary.skip,
            errors: report.summary.error,
          },
          llm: report.llm,
          report: `${options.outputDir}/dry-run.md`,
          json: `${options.outputDir}/dry-run.json`,
          ...(options.mailDetails
            ? {
                proposed: report.proposed.map((p) => ({
                  shouldRegister: true,
                  from: p.sourceFrom,
                  subject: p.sourceSubject,
                  title: p.payload!.summary,
                  start: p.payload!.allDayDate ?? p.payload!.start.dateTime,
                })),
              }
            : {}),
        });
        if (paused) {
          console.error(`LLM判定待ち ${report.remainingLlm}件。判定済みの結果は次回再利用します。`);
        } else if (!report.complete) {
          console.error(
            `メール選別が未完了のため停止しました。取得・解析エラー ${report.summary.error}件。詳細: ${options.outputDir}/dry-run.md`,
          );
          if (options.mailDetails)
            for (const mail of report.messages.filter((m) => m.decision === 'error'))
              console.error(`${mailLabel(mail)}: ${mail.reasons.join(' / ')}`);
          process.exitCode = 2;
        }
        if (store && runId)
          await store.finishRun(
            runId,
            paused ? 'paused' : report.complete ? 'completed' : 'error',
            {
              ...report.summary,
              remainingLlm: report.remainingLlm,
            },
          );
      } catch (error) {
        if (store && runId)
          await store.finishRun(runId, 'error', { message: 'メール取得・選別失敗' });
        throw error;
      } finally {
        await unlock?.();
      }
    }),
  );

program
  .command('audit-forwards')
  .description('Gmail宛Fwを見本に予定判定を監査（送信・登録しない）')
  .option('--since <date>', '転送受信開始日 YYYY-MM-DD', '2026-10-01')
  .option('--from-cache <file>', '取得済みsent-forward-cache.json')
  .option('--inbox-cache <file>', '取得済み受信キャッシュ', 'reports/mail-cache.json')
  .option('--recipient <email>', 'Gmail転送先（1種類だけなら自動検出）')
  .option('--output-dir <directory>', '監査レポート保存先', 'reports')
  .option('--ollama-model <name>', 'ローカルOllamaで見本を検証')
  .option('--sample-uids <uids>', 'LLM検証するSent UID（カンマ区切り）')
  .option('--limit <number>', 'LLM検証の最大件数（ルール監査は全件）', positiveInteger, 6)
  .action(async (options) => {
    const since = parseSince(options.since);
    const sampleUids = options.sampleUids?.split(',').map(positiveInteger);
    const inbox = await readCollection(options.inboxCache, since);
    const forwards: ForwardCache = options.fromCache
      ? JSON.parse(await readFile(options.fromCache, 'utf8'))
      : await collectForwards(since, options.outputDir, options.recipient);
    if (forwards.since !== since.toISOString())
      throw new Error('転送キャッシュと --since が一致しません。');
    const report = await auditForwards(forwards, inbox, options.outputDir, {
      recipient: options.recipient,
      model: options.ollamaModel,
      sampleUids,
      limit: options.limit,
    });
    output({
      referenceCount: report.referenceCount,
      matchedOriginals: report.matchedOriginals,
      missingOrAmbiguousOriginals: report.missingOrAmbiguousOriginals,
      llmChecked: report.llmChecked,
      llmErrors: report.llmErrors,
      report: `${options.outputDir}/forward-audit.md`,
      calendarWrites: 0,
    });
    if (report.llmErrors) process.exitCode = 2;
  });

const authCommands = program
  .command('auth')
  .description('Google OAuthをローカルで認証し、CI用に保存');
authCommands
  .command('login')
  .description('ブラウザーでGoogle OAuth認証（初回のみ）')
  .option(
    '--client-file <file>',
    'デスクトップアプリ用JSON（省略時は環境変数、次に .secrets/google-client.json）',
  )
  .option('--auth-file <file>', 'リフレッシュトークンの保存先', DEFAULT_AUTH_FILE)
  .option('--no-browser', 'ブラウザーを自動起動せずURLを表示')
  .action(async (options) => {
    const path = await loginGoogle(options);
    output({
      authenticated: true,
      authFile: path,
      message: '認証情報は表示しません。このJSONをGOOGLE_OAUTH_JSON Secretとして利用できます。',
    });
  });
authCommands
  .command('status')
  .description('保存済み認証情報でCalendar APIへ接続確認')
  .option('--auth-file <file>', 'ローカル認証情報', DEFAULT_AUTH_FILE)
  .option('--calendar-id <id>', 'カレンダーID（省略時はメインカレンダー）', 'primary')
  .action(async (options) => {
    const api = new GoogleCalendar(await createGoogleAuth(options.authFile), options.calendarId);
    const now = new Date();
    await api.list({
      timeMin: now.toISOString(),
      timeMax: new Date(now.getTime() + 1000).toISOString(),
    });
    output({ authenticated: true, calendarId: options.calendarId, calendarWrites: 0 });
  });
authCommands
  .command('export')
  .description('GitHub Secrets等へ渡すOAuth JSONをファイルへ出力（コンソールには非表示）')
  .option('--auth-file <file>', '元の認証情報', DEFAULT_AUTH_FILE)
  .option('--output <file>', 'Secret用JSONの出力先', '.secrets/github-google-oauth.json')
  .action(async (options) => {
    const path = await writeGoogleAuth(options.output, await readGoogleAuth(options.authFile));
    output({ output: path, secretName: 'GOOGLE_OAUTH_JSON' });
  });

const calendarCommands = program
  .command('calendar')
  .description('選別済み候補のGoogle登録・ICS出力');
calendarCommands
  .command('sync')
  .description('Googleの既存予定と照合（--apply 指定時のみ新規登録）')
  .option('--report <file>', '完了済み選別レポート', 'reports/dry-run.json')
  .option('--calendar-id <id>', 'カレンダーID（省略時はメインカレンダー）', 'primary')
  .option('--auth-file <file>', 'ローカルOAuth情報', DEFAULT_AUTH_FILE)
  .option('--apply', '重複していない未来の確定候補を実際に登録', false)
  .option('--output <file>', '照合・登録結果のJSON', 'reports/calendar-sync.json')
  .option('--no-mail-details', 'コンソールにメールや予定の詳細を表示しない')
  .option('--database', 'PostgreSQLへ照合・登録結果を保存（既定で有効）', true)
  .option('--no-database', 'DBを使わずJSONのみ保存')
  .action(async (options) =>
    withTracking(options.database, async (store) => {
      const selection = await readSelection(options.report);
      const savedAuth = await readGoogleAuth(options.authFile);
      const account = process.env.CALENDAR_HISTORY_NAMESPACE ?? savedAuth.refresh_token;
      const target = calendarTarget(account, options.calendarId);
      const unlock = await store?.lock(`calendar:${target}`);
      let runId: number | undefined;
      try {
        runId = await store?.startRun(
          options.apply ? 'calendar:apply' : 'calendar:preview',
          target,
        );
        if (store) await store.requireSourceMails(selection.events);
        const api = new GoogleCalendar(
          await createGoogleAuth(options.authFile),
          options.calendarId,
        );
        const result = await syncCalendarToFile(selection, api, {
          ...options,
          findRegistration: store ? (event) => store.findRegistration(target, event) : undefined,
          checkpoint:
            store && runId
              ? async (rows) => {
                  const row = rows.at(-1)!;
                  const selected = selection.events.find((e) => e.eventKey === row.eventKey)!;
                  // Preview never overwrites the operational state or applies manual decisions to Google.
                  if (options.apply)
                    await store.saveSync(runId!, target, options.calendarId, selected, row);
                }
              : undefined,
        });
        const counts: Record<string, number> = {};
        for (const row of result.rows) counts[row.action] = (counts[row.action] ?? 0) + 1;
        output({
          mode: result.mode,
          complete: result.complete,
          ...(options.mailDetails ? { calendarId: result.calendarId } : {}),
          calendarWrites: result.calendarWrites,
          pastSkipped: result.pastSkippedAtRead,
          summary: {
            registered: counts.created ?? 0,
            wouldRegister: counts.would_create ?? 0,
            doNotRegister: result.rows.filter((r) => !r.shouldRegister).length,
          },
          output: result.output,
        });
        if (store && runId)
          await store.finishRun(runId, !result.complete ? 'error' : 'completed', counts);
        if (!result.complete) process.exitCode = 2;
      } catch (error) {
        if (store && runId)
          await store.finishRun(runId, 'error', { message: 'カレンダー照合・登録失敗' });
        throw error;
      } finally {
        await unlock?.();
      }
    }),
  );
calendarCommands
  .command('export-ics')
  .description('選別済みの未来の確定候補をICSへ出力（OAuth不要）')
  .option('--report <file>', '完了済み選別レポート', 'reports/dry-run.json')
  .option('--output <file>', 'ICS出力先', 'reports/events.ics')
  .option('--no-mail-details', 'コンソールにメールや予定の詳細を表示しない')
  .action(async (options) =>
    output(await exportIcs(await readSelection(options.report), options.output)),
  );

try {
  await program.parseAsync();
} catch (error) {
  // サーバー応答に含まれる可能性のある認証情報は表示しない。
  let message =
    (showMailDetails && error instanceof Error) || error instanceof GoogleReauthorizationError
      ? error.message
      : 'コマンドの実行に失敗しました。';
  for (const secret of [
    process.env.YAHOO_IMAP_PASSWORD,
    process.env.YAHOO_IMAP_USER,
    process.env.GOOGLE_OAUTH_JSON,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REFRESH_TOKEN,
    process.env.DATABASE_URL,
  ]) {
    if (secret) message = message.split(secret).join('[REDACTED]');
  }
  console.error(`エラー: ${message}`);
  process.exitCode = 1;
}
