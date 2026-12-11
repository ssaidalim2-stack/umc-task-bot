// MCP-коннектор: даёт внешнему ассистенту (Claude Duet / claude.ai) ставить задачи команде
// через этого же бота. Протокол — MCP Streamable HTTP без сессий: каждый POST несёт JSON-RPC,
// ответ — обычный JSON. Задачи создаются так же, как из приложения («Назначить задачу»):
// попадают в раздел «Задачи», исполнитель получает сообщение, дальше — обычные напоминания и утверждение.

import * as db from "./db";
import * as d2 from "./db2";
import { bot } from "./bot";
import { parseDeadline } from "./webapp";
import { formatLocal } from "./time";

const SERVER_INFO = { name: "umc-task-bot", version: "1.0.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const STATUS_LABEL: Record<string, string> = {
  new: "новая", in_progress: "в работе", paused: "на паузе",
  await_manager: "ждёт менеджера", await_admin: "ждёт админа", await_confirm: "ждёт подтверждения",
  done: "выполнена", cancelled: "отменена",
};

const INSTRUCTIONS =
  "Задачи команды маркетингового агентства (Ташкент, UTC+5). Перед назначением задачи вызови list_team, " +
  "чтобы выбрать исполнителя по роли, и list_projects, если задача относится к проекту. " +
  "Дедлайн указывай в местном времени Ташкента. Исполнитель сразу получает задачу в Telegram.";

const TOOLS = [
  {
    name: "list_team",
    description: "Список сотрудников: telegram_id, имя, роли (manager, pm, videographer, editor, designer, sales) и число открытых задач у каждого.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_projects",
    description: "Список проектов (клиентов) агентства: id и название.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_tasks",
    description: "Открытые задачи команды (без ежедневных). Можно отфильтровать по исполнителю, проекту или только просроченные.",
    inputSchema: {
      type: "object",
      properties: {
        assignee: { type: "string", description: "telegram_id или имя исполнителя" },
        project_id: { type: "integer" },
        overdue_only: { type: "boolean", description: "только задачи с прошедшим дедлайном" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_task",
    description: "Назначить задачу сотруднику. Он сразу получает сообщение от бота, задача появляется в приложении, бот напоминает о дедлайне, а готовую работу утверждает менеджер/админ.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "коротко, что сделать" },
        assignee: { type: "string", description: "telegram_id или имя исполнителя из list_team" },
        deadline: { type: "string", description: "местное время Ташкента: \"2026-12-12 18:00\" или \"12.12 18:00\"; без времени — 18:00" },
        description: { type: "string", description: "подробности, ссылки, требования" },
        project_id: { type: "integer", description: "id из list_projects" },
      },
      required: ["title", "assignee"],
    },
  },
  {
    name: "update_task",
    description: "Изменить открытую задачу: название, дедлайн, исполнителя или отменить её. Исполнитель получает уведомление об изменении.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "integer" },
        title: { type: "string" },
        deadline: { type: "string", description: "местное время Ташкента, как в create_task" },
        assignee: { type: "string", description: "новый исполнитель: telegram_id или имя" },
        cancel: { type: "boolean", description: "true — отменить задачу" },
      },
      required: ["task_id"],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: "send_message",
    description: "Написать сотруднику в Telegram от имени бота: напоминание, уточнение, пинг по задаче.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "telegram_id или имя сотрудника" },
        text: { type: "string" },
      },
      required: ["to", "text"],
    },
  },
];

class ToolError extends Error {}

// дедлайн: ISO с зоной, "ГГГГ-ММ-ДД[ ЧЧ:ММ]" или "ДД.ММ[.ГГГГ] [ЧЧ:ММ]" — всё в местном времени, кроме ISO с зоной
export function toDeadline(s: unknown): string | null {
  if (s == null || s === "") return null;
  const str = String(s).trim();
  if (/T.*(Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  const iso = m ? parseDeadline(`${m[3]}.${m[2]}.${m[1]}${m[4] ? ` ${m[4]}:${m[5]}` : ""}`) : parseDeadline(str);
  if (!iso) throw new ToolError(`Не понял дедлайн «${str}». Формат: "2026-12-12 18:00" (время Ташкента).`);
  return iso;
}

async function activeMembers(): Promise<db.Member[]> {
  const members = await db.listMembers();
  const pending = await d2.getPendingBulk(members.map((m) => m.telegram_id));
  return members.filter((m) => !pending.has(m.telegram_id));
}

async function findMember(ref: unknown): Promise<db.Member> {
  const q = String(ref ?? "").trim().replace(/^@/, "");
  if (!q) throw new ToolError("Не указан сотрудник.");
  const members = await activeMembers();
  if (/^\d+$/.test(q)) {
    const m = members.find((x) => x.telegram_id === +q);
    if (m) return m;
  }
  const lq = q.toLowerCase();
  const exact = members.filter((m) => (m.name || "").toLowerCase() === lq || (m.username || "").toLowerCase() === lq);
  const hits = exact.length ? exact : members.filter((m) => `${m.name || ""} ${m.username || ""}`.toLowerCase().includes(lq));
  if (hits.length === 1) return hits[0];
  const names = (hits.length ? hits : members).map((m) => `${m.name || m.username} (${m.telegram_id})`).join(", ");
  throw new ToolError(hits.length ? `«${q}» подходит нескольким: ${names}. Уточни telegram_id.` : `Нет сотрудника «${q}». В команде: ${names}.`);
}

function memberLabel(m: db.Member | null | undefined, fallback?: string | null): string {
  return m ? m.name || (m.username ? `@${m.username}` : String(m.telegram_id)) : fallback || "—";
}

function rolesOf(m: db.Member): string[] {
  return m.is_admin ? ["admin", ...db.memberRoleList(m).filter((r) => r !== "member")] : db.memberRoleList(m);
}

async function callTool(name: string, args: any): Promise<string> {
  switch (name) {
    case "list_team": {
      const [members, open] = await Promise.all([activeMembers(), d2.listOpenTasks()]);
      if (!members.length) throw new ToolError("Список команды пуст — база недоступна или в боте ещё никого нет.");
      const rows = members.map((m) => ({
        telegram_id: m.telegram_id,
        name: memberLabel(m),
        roles: rolesOf(m),
        open_tasks: open.filter((t) => t.assignee_id === m.telegram_id).length,
      }));
      return JSON.stringify(rows, null, 1);
    }
    case "list_projects": {
      const projects = (await d2.getProjectsWithMeta()).filter((p) => !p.archived);
      return JSON.stringify(projects.map((p) => ({ id: p.id, name: p.name, description: p.description || undefined })), null, 1);
    }
    case "list_tasks": {
      const [open, members, projects] = await Promise.all([d2.listOpenTasks(), db.listMembers(), d2.getProjects()]);
      let rows = open.filter((t) => t.status !== "template");
      if (args.assignee) {
        const m = await findMember(args.assignee);
        rows = rows.filter((t) => t.assignee_id === m.telegram_id || (!t.assignee_id && d2.resolveMemberSync(members, t.assignee_name || "")?.telegram_id === m.telegram_id));
      }
      if (args.project_id) rows = rows.filter((t) => t.project_id === +args.project_id);
      const now = Date.now();
      if (args.overdue_only) rows = rows.filter((t) => t.deadline && new Date(t.deadline).getTime() < now);
      return JSON.stringify(rows.map((t) => ({
        id: t.id,
        title: t.title,
        assignee: memberLabel(members.find((m) => m.telegram_id === t.assignee_id), t.assignee_name),
        project: projects.find((p) => p.id === t.project_id)?.name,
        deadline: t.deadline ? formatLocal(t.deadline) : null,
        overdue: !!t.deadline && new Date(t.deadline).getTime() < now,
        status: STATUS_LABEL[t.status] || t.status,
      })), null, 1);
    }
    case "create_task": {
      const title = String(args.title || "").trim();
      if (!title) throw new ToolError("Пустое название задачи.");
      const m = await findMember(args.assignee);
      const deadline = toDeadline(args.deadline);
      const projectId = args.project_id ? +args.project_id : null;
      const project = projectId ? await d2.getProject(projectId) : null;
      if (projectId && !project) throw new ToolError(`Нет проекта с id ${projectId}.`);
      const description = args.description ? String(args.description).trim() : null;
      const id = await d2.createAdhocTask({ title, description, assignee_id: m.telegram_id, assignee_name: m.name, project_id: projectId, deadline });
      if (!id) throw new ToolError("База не сохранила задачу.");
      await db.logAction(id, 0, "mcp:create");
      const lines = [`📌 Тебе назначена задача: ${title}`];
      if (project) lines.push(`📁 Проект: ${project.name}`);
      if (deadline) lines.push(`⏰ Дедлайн: ${formatLocal(deadline)}`);
      if (description) lines.push("", description);
      let delivered = true;
      try { await bot.api.sendMessage(m.telegram_id, lines.join("\n")); } catch { delivered = false; }
      return `Задача #${id} «${title}» назначена: ${memberLabel(m)}${deadline ? `, дедлайн ${formatLocal(deadline)}` : ""}.` +
        (delivered ? "" : " ⚠️ Сообщение не доставлено (сотрудник не запускал бота) — задача всё равно в приложении.");
    }
    case "update_task": {
      const t = await d2.getTaskRow(+args.task_id);
      if (!t || t.kind === "daily") throw new ToolError(`Нет задачи #${args.task_id}.`);
      if (t.status === "done" || t.status === "cancelled") throw new ToolError(`Задача #${t.id} уже ${STATUS_LABEL[t.status]}.`);
      const old = t.assignee_id ? await db.getMember(t.assignee_id) : null;
      if (args.cancel) {
        await d2.setTaskStatus(t.id, "cancelled");
        await db.logAction(t.id, 0, "mcp:cancel");
        if (old) { try { await bot.api.sendMessage(old.telegram_id, `🚫 Задача «${t.title}» отменена.`); } catch {} }
        return `Задача #${t.id} отменена.`;
      }
      const patch: any = { updated_at: new Date().toISOString() };
      const changes: string[] = [];
      if (args.title && String(args.title).trim() !== t.title) { patch.title = String(args.title).trim(); changes.push(`название: ${patch.title}`); }
      if (args.deadline) {
        patch.deadline = toDeadline(args.deadline);
        // новый дедлайн — напоминания по нему должны прийти заново
        Object.assign(patch, { reminded_24h: false, reminded_1h: false, reminded_overdue: false });
        changes.push(`дедлайн: ${formatLocal(patch.deadline)}`);
      }
      let next: db.Member | null = null;
      if (args.assignee) {
        next = await findMember(args.assignee);
        if (next.telegram_id !== t.assignee_id) { patch.assignee_id = next.telegram_id; patch.assignee_name = next.name; changes.push(`исполнитель: ${memberLabel(next)}`); }
        else next = null;
      }
      if (!changes.length) return `Задача #${t.id}: изменений нет.`;
      const { error } = await db.supabase.from("tasks").update(patch).eq("id", t.id);
      if (error) throw new ToolError(error.message);
      await db.logAction(t.id, 0, `mcp:update ${changes.join("; ")}`);
      const title = patch.title || t.title;
      const dl = patch.deadline ?? t.deadline;
      if (next) {
        try { await bot.api.sendMessage(next.telegram_id, `📌 Тебе передана задача: ${title}${dl ? `\n⏰ Дедлайн: ${formatLocal(dl)}` : ""}`); } catch {}
        if (old) { try { await bot.api.sendMessage(old.telegram_id, `↪️ Задачу «${t.title}» передали другому сотруднику.`); } catch {} }
      } else if (old) {
        try { await bot.api.sendMessage(old.telegram_id, `✏️ Задача «${title}» изменена — ${changes.join(", ")}.`); } catch {}
      }
      return `Задача #${t.id} обновлена — ${changes.join(", ")}.`;
    }
    case "send_message": {
      const text = String(args.text || "").trim();
      if (!text) throw new ToolError("Пустое сообщение.");
      const m = await findMember(args.to);
      try { await bot.api.sendMessage(m.telegram_id, text); }
      catch (e: any) { throw new ToolError(`Не доставлено ${memberLabel(m)}: ${e?.description || e?.message || e}`); }
      return `Отправлено: ${memberLabel(m)}.`;
    }
  }
  throw new ToolError(`Неизвестный инструмент ${name}.`);
}

// один JSON-RPC запрос → ответ (null для уведомлений, на них не отвечают)
export async function handleRpc(msg: any): Promise<any | null> {
  const id = msg?.id;
  const isNotification = id === undefined || id === null;
  const ok = (result: any) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid Request");

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return isNotification ? null : ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      try {
        const text = await callTool(name, msg.params?.arguments || {});
        return ok({ content: [{ type: "text", text }] });
      } catch (e: any) {
        if (!(e instanceof ToolError)) console.error("mcp tool error", name, e);
        return ok({ content: [{ type: "text", text: e instanceof ToolError ? e.message : "Ошибка сервера, попробуй ещё раз." }], isError: true });
      }
    }
  }
  if (isNotification) return null;
  return fail(-32601, `Method not found: ${msg.method}`);
}
