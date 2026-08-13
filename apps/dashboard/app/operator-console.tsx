"use client";
/* eslint-disable @typescript-eslint/no-explicit-any, @next/next/no-img-element */

import { useCallback, useEffect, useState } from "react";

const API = "";

type Tab = "operations" | "inbox" | "outbox" | "flows" | "settings";
type SessionStatus = "disabled" | "idle" | "starting" | "qr" | "ready" | "disconnected" | "error";

interface Session {
  provider: "openwa" | "simulator";
  status: SessionStatus;
  sessionId: string;
  qrDataUrl: string | null;
  lastError: string | null;
  lastReadyAt: number | null;
}

interface Settings {
  operatingMode: "shadow" | "closed_loop";
  outboxMode: "preview" | "automatic";
  contactPolicy: "allowlist" | "all_inbound";
  globalKillSwitch: boolean;
  sessionId: string;
}

interface AiStatus {
  provider: "openai";
  configured: boolean;
  sellerModel: string;
  receiptModel: string;
  keyHint: string | null;
}

interface DeploymentReadiness {
  serverReady: boolean;
  phoneReady: boolean;
  generatedAt: number;
  checks: Array<{
    id: string;
    label: string;
    phase: "server" | "phone";
    status: "pass" | "pending" | "fail";
    detail: string;
  }>;
}

interface Conversation {
  id: string;
  contactMasked: string;
  displayName: string | null;
  flowId: string | null;
  state: string;
  humanControl: boolean;
  lastMessageAt: number;
  unread: number;
}

interface OutboxItem {
  id: string;
  conversationId: string;
  contactMasked: string;
  displayName: string | null;
  kind: string;
  payload: Record<string, any>;
  status: string;
  scheduledAt: number;
  createdAt: number;
  lastError: string | null;
}

interface AllowlistItem {
  id: string;
  label: string;
  contactMasked: string;
  enabled: boolean;
  createdAt: number;
}

interface ActivationRule {
  id: string;
  mode: "contains" | "exact" | "starts_with" | "regex";
  value: string;
  enabled: boolean;
}

interface FlowAsset {
  id: string;
  label: string;
  kind: "audio" | "image" | "document";
  path: string;
  filename?: string;
}

interface FlowDefinition {
  schemaVersion: 1;
  name: string;
  slug: string;
  product: string;
  enabled: boolean;
  isDefault: boolean;
  activationRules: ActivationRule[];
  copy: Record<string, string>;
  assets: {
    afterGate1: FlowAsset[];
    afterGate2: FlowAsset[];
    deliveryBundle: FlowAsset[];
    postReceipt: FlowAsset[];
  };
  timing: { paymentDelayMinutes: number; remarketing1Hours: number; remarketing2Hours: number };
  receipt: { approvalConfidence: number };
  ai?: {
    sellerEnabled: boolean;
    sellerModel: string;
    sellerInstructions: string;
    knowledgeBase: string;
    maxReplyCharacters: number;
    receiptEnabled: boolean;
    receiptModel: string;
  };
}

interface FlowListItem {
  id: string;
  name: string;
  slug: string;
  enabled: boolean;
  isDefault: boolean;
  activeVersion: number;
  draftVersion: number;
  updatedAt: number;
}

interface Bootstrap {
  summary: { conversations: number; awaiting: number; outboxDrafts: number; humanControl: number; reconciled: number };
  settings: Settings;
  ai: AiStatus;
  session: Session;
  allowlist: AllowlistItem[];
  flows: FlowListItem[];
  conversations: Conversation[];
  outbox: OutboxItem[];
  readiness: DeploymentReadiness;
}

const EMPTY: Bootstrap = {
  summary: { conversations: 0, awaiting: 0, outboxDrafts: 0, humanControl: 0, reconciled: 0 },
  settings: { operatingMode: "shadow", outboxMode: "preview", contactPolicy: "all_inbound", globalKillSwitch: true, sessionId: "vibe-wa-qa" },
  ai: { provider: "openai", configured: false, sellerModel: "gpt-5-nano", receiptModel: "gpt-5-nano", keyHint: null },
  session: { provider: "simulator", status: "idle", sessionId: "vibe-wa-qa", qrDataUrl: null, lastError: null, lastReadyAt: null },
  allowlist: [],
  flows: [],
  conversations: [],
  outbox: [],
  readiness: { serverReady: false, phoneReady: false, generatedAt: 0, checks: [] },
};

export function OperatorConsole() {
  const [tab, setTab] = useState<Tab>("operations");
  const [data, setData] = useState<Bootstrap>(EMPTY);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [selectedConversation, setSelectedConversation] = useState<string | null>(null);
  const [selectedFlow, setSelectedFlow] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api<Bootstrap>("/api/bootstrap");
      setData({
        ...next,
        settings: {
          ...next.settings,
          contactPolicy: next.settings.contactPolicy ?? "allowlist",
        },
        ai: next.ai ?? EMPTY.ai,
        readiness: next.readiness ?? EMPTY.readiness,
      });
      setConnected(true);
      if (!selectedConversation && next.conversations[0]) setSelectedConversation(next.conversations[0].id);
      if (!selectedFlow && next.flows[0]) setSelectedFlow(next.flows[0].id);
    } catch {
      setConnected(false);
    } finally {
      setLoading(false);
    }
  }, [selectedConversation, selectedFlow]);

  useEffect(() => {
    const initialRefresh = window.setTimeout(() => void refresh(), 0);
    const events = new EventSource(`${API}/api/events`);
    const update = () => void refresh();
    ["session.changed", "message.inbound", "conversation.updated", "outbox.created", "outbox.updated", "settings.updated", "flow.updated", "flow.published", "allowlist.updated"].forEach((name) => events.addEventListener(name, update));
    events.onerror = () => setConnected(false);
    return () => {
      window.clearTimeout(initialRefresh);
      events.close();
    };
  }, [refresh]);

  function show(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(null), 3200);
  }

  async function mutate(path: string, options?: RequestInit, message?: string) {
    try {
      await api(path, options);
      if (message) show(message);
      await refresh();
    } catch (error) {
      show(error instanceof Error ? error.message : "No se pudo completar");
    }
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><i /><i /><i /></span>
          <div><strong>Vibe Conversa</strong><small>Sales automation OS</small></div>
        </div>
        <nav aria-label="Navegación principal">
          <Nav active={tab === "operations"} icon="◫" label="Operación" onClick={() => setTab("operations")} />
          <Nav active={tab === "inbox"} icon="◌" label="Conversaciones" count={data.conversations.length} onClick={() => setTab("inbox")} />
          <Nav active={tab === "outbox"} icon="↗" label="Bandeja de salida" count={data.summary.outboxDrafts} onClick={() => setTab("outbox")} />
          <Nav active={tab === "flows"} icon="⌘" label="Flujos" count={data.flows.length} onClick={() => setTab("flows")} />
          <Nav active={tab === "settings"} icon="⚙" label="Configuración" onClick={() => setTab("settings")} />
        </nav>
        <div className="sidebar-foot">
          <div className={`connection-dot ${connected ? "online" : "offline"}`} />
          <div><strong>{connected ? "Motor operativo activo" : "API desconectada"}</strong><small>{connected ? "Persistencia cifrada" : "Revisa el servicio"}</small></div>
        </div>
      </aside>

      <section className="workspace">
        <Header tab={tab} data={data} onRefresh={() => void refresh()} />
        {loading ? <Loading /> : !connected ? <Offline onRetry={() => void refresh()} /> : (
          <>
            {tab === "operations" && <Operations data={data} mutate={mutate} show={show} />}
            {tab === "inbox" && <Inbox data={data} selected={selectedConversation} select={setSelectedConversation} mutate={mutate} />}
            {tab === "outbox" && <Outbox data={data} mutate={mutate} />}
            {tab === "flows" && <Flows data={data} selected={selectedFlow} select={setSelectedFlow} mutate={mutate} show={show} />}
            {tab === "settings" && <SettingsPanel data={data} mutate={mutate} />}
          </>
        )}
      </section>
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}

function Nav({ active, icon, label, count, onClick }: { active: boolean; icon: string; label: string; count?: number; onClick: () => void }) {
  return <button className={`nav-item ${active ? "active" : ""}`} onClick={onClick}><span className="nav-icon">{icon}</span><span>{label}</span>{count !== undefined && <em>{count}</em>}</button>;
}

function Header({ tab, data, onRefresh }: { tab: Tab; data: Bootstrap; onRefresh: () => void }) {
  const titles: Record<Tab, [string, string]> = {
    operations: ["Centro de operaciones", "El estado real del sistema, en una sola vista."],
    inbox: ["Conversaciones", "Mensajes, estado y control humano."],
    outbox: ["Bandeja de salida", "Revisa exactamente qué saldrá antes de enviarlo."],
    flows: ["Constructor de flujos", "Copy, activadores, archivos y tiempos versionados."],
    settings: ["Configuración y seguridad", "Sesión, cobertura de contactos y límites de operación."],
  };
  return <header className="topbar"><div><p className="eyebrow">Vibe Conversa · Sales OS</p><h1>{titles[tab][0]}</h1><p>{titles[tab][1]}</p></div><div className="top-actions"><span className={`ai-status ${data.ai.configured ? "ready" : "idle"}`}><i />{data.ai.configured ? "OpenAI activo" : "Configura OpenAI"}</span><StatusPill status={data.session.status} label={data.session.provider === "simulator" ? "Simulador" : "WhatsApp"} /><button className="icon-button" aria-label="Actualizar" onClick={onRefresh}>↻</button></div></header>;
}

function Operations({ data, mutate, show }: { data: Bootstrap; mutate: (path: string, options?: RequestInit, message?: string) => Promise<void>; show: (message: string) => void }) {
  const [testMessage, setTestMessage] = useState("Quiero información de costura");
  const [testContact, setTestContact] = useState("");
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const enabledQa = data.allowlist.find((item) => item.enabled);
  return <div className="page-stack">
    <section className="command-hero">
      <div><p className="eyebrow">Operación inteligente</p><h2>De la primera pregunta al comprobante, sin perder el control.</h2><p>Vendedor con IA, automatización determinista y revisión humana trabajando sobre el mismo flujo.</p></div>
      <div className="agent-row"><Agent name="Vendedor IA" detail={data.ai.sellerModel} ready={data.ai.configured} /><Agent name="Analista de pagos" detail={data.ai.receiptModel} ready={data.ai.configured} /><Agent name="Motor de flujo" detail="Compuertas + remarketing" ready /></div>
    </section>
    <section className={`safety-banner ${data.settings.globalKillSwitch ? "safe" : "live"}`}>
      <div className="safety-icon">{data.settings.globalKillSwitch ? "■" : "●"}</div>
      <div><strong>{data.settings.globalKillSwitch ? "Envíos bloqueados" : "Envíos habilitados"}</strong><p>{data.settings.globalKillSwitch ? "Puedes observar, configurar y simular. Nada sale a WhatsApp." : data.settings.outboxMode === "preview" ? "Solo salen mensajes aprobados manualmente." : data.settings.contactPolicy === "all_inbound" ? "El closed loop responde automáticamente a cualquier persona que escriba primero." : "El closed loop responde automáticamente a la allowlist de QA."}</p></div>
      <button className={data.settings.globalKillSwitch ? "button primary" : "button danger"} onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { globalKillSwitch: !data.settings.globalKillSwitch }), data.settings.globalKillSwitch ? "Kill switch desactivado" : "Envíos bloqueados")}>{data.settings.globalKillSwitch ? "Habilitar controles de envío" : "Bloquear todo ahora"}</button>
    </section>


    <ReadinessPanel readiness={data.readiness} />

    <div className="metric-grid">
      <Metric label="Conversaciones" value={data.summary.conversations} hint="Histórico local" />
      <Metric label="Esperando respuesta" value={data.summary.awaiting} hint="Dentro de G1–G3" />
      <Metric label="Por revisar" value={data.summary.outboxDrafts} hint="Borradores de salida" accent />
      <Metric label="Control humano" value={data.summary.humanControl} hint="Automatización pausada" />
      <Metric label="Conciliadas" value={data.summary.reconciled} hint="Verdad financiera" />
    </div>

    <div className="two-column">
      <section className="panel session-panel"><PanelTitle kicker="Conexión" title="Sesión de WhatsApp" badge={<StatusPill status={data.session.status} />} />
        <div className="session-body">
          {data.session.qrDataUrl ? <div className="qr-wrap"><img src={data.session.qrDataUrl} alt="Código QR para vincular WhatsApp Business" /><p>En WhatsApp Business: <b>Configuración → Dispositivos vinculados → Vincular dispositivo</b>.</p></div> : <div className="phone-visual"><div className="phone-dot" /><div className="phone-ring"><span>{data.session.status === "ready" ? "✓" : "QR"}</span></div><h3>{sessionTitle(data.session)}</h3><p>{sessionDescription(data.session)}</p></div>}
          {data.session.lastError && <div className="inline-error">{data.session.lastError}</div>}
          <div className="button-row">
            <button className="button primary" onClick={() => { if (window.confirm("Conectar OpenWA abrirá una sesión no oficial de WhatsApp Web. ¿Continuar con un número dedicado de QA?")) void mutate("/api/session/connect", jsonOptions("POST", { confirm: true, sessionId: data.settings.sessionId }), "Conexión iniciada"); }}>Mostrar QR</button>
            <button className="button secondary" onClick={() => void mutate("/api/session/simulator", jsonOptions("POST", {}), "Simulador activo")}>Usar simulador</button>
            {data.session.status !== "idle" && <button className="button ghost" onClick={() => void mutate("/api/session/disconnect", jsonOptions("POST", {}), "Sesión detenida")}>Desconectar</button>}
            {data.session.provider === "openwa" && data.session.status === "ready" && <button className="button ghost danger-text" onClick={() => { if (window.confirm("Esto desvinculará el dispositivo de WhatsApp. ¿Continuar?")) void mutate("/api/session/logout", jsonOptions("POST", { confirm: true }), "Dispositivo desvinculado"); }}>Desvincular</button>}
          </div>
        </div>
      </section>

      <section className="panel"><PanelTitle kicker="Modo de trabajo" title="Guardas operativas" />
        <div className="guard-list">
          <Guard title="Shadow mode" description="Guarda inbound, sin generar respuestas." active={data.settings.operatingMode === "shadow"} onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { operatingMode: "shadow" }))} />
          <Guard title="Closed loop" description={data.settings.contactPolicy === "all_inbound" ? "Ejecuta el flujo para cualquier conversación entrante." : "Ejecuta el flujo sólo para la allowlist de QA."} active={data.settings.operatingMode === "closed_loop"} onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { operatingMode: "closed_loop" }))} />
          <Guard title="Revisión antes de enviar" description="Cada salida espera tu aprobación." active={data.settings.outboxMode === "preview"} onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { outboxMode: "preview" }))} />
          <Guard title="Automático" description="Envía sin aprobación; conserva kill switch y límites de IA." active={data.settings.outboxMode === "automatic"} warning onClick={() => { if (window.confirm(data.settings.contactPolicy === "all_inbound" ? "¿Habilitar respuestas automáticas para cualquier número que escriba primero?" : "¿Habilitar modo automático para la allowlist de QA?")) void mutate("/api/settings", jsonOptions("PATCH", { outboxMode: "automatic" })); }} />
        </div>
      </section>
    </div>

    <section className="panel simulator"><PanelTitle kicker="Laboratorio" title="Simular conversación y comprobante" badge={<span className="tag">No envía nada real</span>} />
      <div className="sim-form"><label>Número de prueba<input value={testContact} onChange={(event) => setTestContact(event.target.value)} placeholder={data.settings.contactPolicy === "allowlist" && enabledQa ? "Usa el número ya autorizado" : "525512345678"} /></label><label className="grow">Mensaje entrante<input value={testMessage} onChange={(event) => setTestMessage(event.target.value)} /></label><button className="button primary" onClick={async () => { const contact = testContact.replace(/\D/g, ""); if (!contact) return show("Escribe un número con código de país"); await mutate("/api/test/inbound", jsonOptions("POST", { contactRef: contact, body: testMessage, type: "text" }), "Mensaje simulado recibido"); }}>Inyectar mensaje</button></div>
      <div className="receipt-lab"><div><strong>Probar analizador de comprobantes</strong><small>Disponible cuando la conversación ya espera el comprobante.</small></div><label className="button ghost file-button">{receiptFile ? receiptFile.name : "Elegir imagen o PDF"}<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(event) => setReceiptFile(event.target.files?.[0] ?? null)} /></label><button className="button secondary" disabled={!receiptFile || !testContact.trim()} onClick={async () => { if (!receiptFile) return; const contact = testContact.replace(/\D/g, ""); try { const response = await fetch(`${API}/api/test/receipt`, { method: "POST", headers: { "content-type": receiptFile.type || "image/jpeg", "x-filename": receiptFile.name, "x-contact-ref": contact }, body: receiptFile }); const payload = await response.json().catch(() => ({})); if (!response.ok) throw new Error(payload.error ?? "No se pudo analizar"); show("Comprobante enviado al analizador"); setReceiptFile(null); await mutate("/api/bootstrap", undefined); } catch (error) { show(error instanceof Error ? error.message : "No se pudo analizar"); } }}>Analizar con IA</button></div>
    </section>
  </div>;
}

function Agent({ name, detail, ready }: { name: string; detail: string; ready: boolean }) { return <div className="agent-chip"><span className={ready ? "on" : "off"}>{ready ? "✓" : "!"}</span><div><strong>{name}</strong><small>{detail}</small></div></div>; }

function ReadinessPanel({ readiness }: { readiness: DeploymentReadiness }) {
  return <section className="panel readiness-panel"><PanelTitle kicker="Preflight" title="Checklist de salida" badge={<span className={`tag ${readiness.phoneReady ? "tag-ready" : ""}`}>{readiness.phoneReady ? "Listo para E2E" : readiness.serverReady ? "Servidor listo" : "Configuración pendiente"}</span>} /><div className="readiness-grid">{readiness.checks.map((item) => <div className={`readiness-item ${item.status}`} key={item.id}><span>{item.status === "pass" ? "✓" : "!"}</span><div><strong>{item.label}</strong><small>{item.detail}</small></div><em>{item.phase === "server" ? "Servidor" : "Teléfono"}</em></div>)}</div></section>;
}

function Metric({ label, value, hint, accent }: { label: string; value: number; hint: string; accent?: boolean }) { return <div className={`metric ${accent ? "accent" : ""}`}><span>{label}</span><strong>{value}</strong><small>{hint}</small></div>; }
function PanelTitle({ kicker, title, badge }: { kicker: string; title: string; badge?: React.ReactNode }) { return <div className="panel-title"><div><p className="eyebrow">{kicker}</p><h2>{title}</h2></div>{badge}</div>; }
function Guard({ title, description, active, warning, onClick }: { title: string; description: string; active: boolean; warning?: boolean; onClick: () => void }) { return <button className={`guard ${active ? "active" : ""} ${warning ? "warning" : ""}`} onClick={onClick}><span className="radio">{active ? "●" : "○"}</span><span><strong>{title}</strong><small>{description}</small></span></button>; }

function Inbox({ data, selected, select, mutate }: { data: Bootstrap; selected: string | null; select: (id: string) => void; mutate: (path: string, options?: RequestInit, message?: string) => Promise<void> }) {
  const [detail, setDetail] = useState<any>(null);
  const [manual, setManual] = useState("");
  useEffect(() => { if (selected) api(`/api/conversations/${selected}`).then(setDetail).catch(() => setDetail(null)); }, [selected, data]);
  const active = data.conversations.find((item) => item.id === selected);
  return <div className="inbox-layout">
    <aside className="conversation-list"><div className="list-head"><strong>Todos</strong><span>{data.conversations.length}</span></div>{data.conversations.length === 0 ? <Empty compact title="Aún no hay conversaciones" text="Conecta shadow mode o usa el simulador." /> : data.conversations.map((item) => <button key={item.id} className={`conversation-row ${selected === item.id ? "active" : ""}`} onClick={() => select(item.id)}><span className="avatar">{(item.displayName ?? "QA").slice(0, 1).toUpperCase()}</span><span className="conversation-copy"><strong>{item.displayName ?? item.contactMasked}</strong><small>{humanState(item.state)}</small></span><span className="conversation-meta"><time>{relativeTime(item.lastMessageAt)}</time>{item.unread > 0 && <em>{item.unread}</em>}</span></button>)}</aside>
    <section className="chat-panel">{!active || !detail ? <Empty title="Selecciona una conversación" text="Aquí verás mensajes, estados y salidas pendientes." /> : <>
      <div className="chat-head"><div><strong>{active.displayName ?? active.contactMasked}</strong><span>{active.contactMasked} · {humanState(active.state)}</span></div><button className={`button ${active.humanControl ? "secondary" : "ghost"}`} onClick={() => void mutate(`/api/conversations/${active.id}/human-control`, jsonOptions("POST", { enabled: !active.humanControl }), active.humanControl ? "Automatización disponible" : "Control humano activado")}>{active.humanControl ? "Devolver al flujo" : "Tomar control"}</button></div>
      <div className="timeline">{detail.messages?.map((message: any) => <div key={message.id} className={`message ${message.direction}`}><p>{message.body}</p><small>{formatTime(message.createdAt)} · {message.status}</small></div>)}{detail.outbox?.filter((item: any) => item.status === "draft").map((item: any) => <div key={item.id} className="message pending"><p>Salida pendiente: {previewPayload(item.payload)}</p><small>Esperando aprobación</small></div>)}</div>
      <div className="state-strip"><span>Estado</span><strong>{humanState(active.state)}</strong><small>{detail.events?.length ?? 0} eventos registrados</small></div>
      {active.state === "RECEIPT_APPROVED" && <div className="audit-strip"><div><strong>Conciliación manual pendiente</strong><small>La IA aprobó el documento; confirma ahora si el dinero aparece en el banco.</small></div><button className="button secondary" onClick={() => { const declared = detail.conversation?.domain?.declaredAmount ?? 97; const value = window.prompt("Monto conciliado en MXN", String(declared)); if (value === null) return; const amount = Number(value); if (!Number.isFinite(amount) || amount <= 0) return; if (window.confirm(`¿Confirmar que recibiste $${amount.toFixed(2)} MXN?`)) void mutate(`/api/conversations/${active.id}/audit`, jsonOptions("POST", { confirm: true, result: "reconciled", reconciledAmount: amount }), "Pago conciliado"); }}>Marcar recibido</button><button className="button ghost danger-text" onClick={() => { if (window.confirm("¿Marcar este comprobante como rechazado después de la auditoría?")) void mutate(`/api/conversations/${active.id}/audit`, jsonOptions("POST", { confirm: true, result: "rejected" }), "Comprobante rechazado"); }}>Rechazar</button></div>}
      <div className="composer"><textarea value={manual} onChange={(event) => setManual(event.target.value)} placeholder={active.humanControl ? "Escribe una respuesta manual…" : "Toma control humano para responder"} disabled={!active.humanControl} /><button className="button primary" disabled={!active.humanControl || !manual.trim()} onClick={async () => { await mutate(`/api/conversations/${active.id}/messages`, jsonOptions("POST", { body: manual }), "Respuesta agregada a revisión"); setManual(""); }}>Agregar a salida</button></div>
    </>}</section>
    <aside className="detail-panel">{active && detail ? <><p className="eyebrow">Contexto</p><h3>{active.displayName ?? "Contacto QA"}</h3><Info label="Estado" value={humanState(active.state)} /><Info label="Flujo" value={data.flows.find((flow) => flow.id === active.flowId)?.name ?? "Sin asignar"} /><Info label="Control" value={active.humanControl ? "Humano" : "Automático"} /><Info label="Última actividad" value={relativeTime(active.lastMessageAt)} /><div className="event-mini"><strong>Últimos eventos</strong>{detail.events?.slice(-5).reverse().map((event: any) => <div key={event.id}><span className="event-dot" /><p>{event.type}</p><time>{formatTime(event.createdAt)}</time></div>)}</div></> : null}</aside>
  </div>;
}

function Outbox({ data, mutate }: { data: Bootstrap; mutate: (path: string, options?: RequestInit, message?: string) => Promise<void> }) {
  const [filter, setFilter] = useState("draft");
  const items = data.outbox.filter((item) => filter === "all" || item.status === filter);
  return <div className="page-stack"><div className="filter-bar"><div className="segmented">{["draft", "approved", "sent", "failed", "all"].map((value) => <button key={value} className={filter === value ? "active" : ""} onClick={() => setFilter(value)}>{value === "draft" ? "Por revisar" : value === "approved" ? "Aprobados" : value === "sent" ? "Enviados" : value === "failed" ? "Con error" : "Todos"}</button>)}</div><p>{items.length} elementos</p></div>
    {items.length === 0 ? <Empty title="Esta bandeja está limpia" text="Las respuestas generadas aparecerán aquí con su preview exacto." /> : <div className="outbox-grid">{items.map((item) => <article key={item.id} className="outbox-card"><div className="outbox-top"><div><span className={`kind kind-${item.kind}`}>{kindLabel(item.kind)}</span><strong>{item.displayName ?? item.contactMasked}</strong><small>{item.contactMasked} · {formatDateTime(item.scheduledAt)}</small></div><StatusPill status={item.status as any} /></div><div className="preview-box"><p>{previewPayload(item.payload)}</p>{item.payload.missing > 0 && <div className="inline-error">Faltan {item.payload.missing} archivos por configurar.</div>}</div>{item.lastError && <div className="inline-error">{item.lastError}</div>}<div className="outbox-actions">{item.status === "draft" && <><button className="button primary" disabled={item.payload.missing > 0} onClick={() => void mutate(`/api/outbox/${item.id}/approve`, jsonOptions("POST", {}), "Salida aprobada")}>Aprobar</button><button className="button ghost" onClick={() => void mutate(`/api/outbox/${item.id}/cancel`, jsonOptions("POST", {}), "Salida cancelada")}>Cancelar</button></>}<span>ID {item.id.slice(0, 8)}</span></div></article>)}</div>}
  </div>;
}

function Flows({ data, selected, select, mutate, show }: { data: Bootstrap; selected: string | null; select: (id: string) => void; mutate: (path: string, options?: RequestInit, message?: string) => Promise<void>; show: (message: string) => void }) {
  const [definition, setDefinition] = useState<FlowDefinition | null>(null);
  const [version, setVersion] = useState(0);
  const [simulation, setSimulation] = useState<any>(null);
  const [section, setSection] = useState("identity");
  useEffect(() => { if (selected) api<any>(`/api/flows/${selected}`).then((value) => { setDefinition(normalizeFlowDefinition(value.draft.definition)); setVersion(value.draft.version); }).catch(() => setDefinition(null)); }, [selected, data]);
  const flow = data.flows.find((item) => item.id === selected);
  if (!flow || !definition) return <Empty title="Selecciona un flujo" text="El flujo inicial de Costura se crea automáticamente." />;
  async function save() { await mutate(`/api/flows/${flow.id}`, jsonOptions("PUT", definition), "Borrador guardado"); }
  async function publish() { if (!window.confirm("Publicar hará que las conversaciones nuevas usen esta versión. ¿Continuar?")) return; await save(); await mutate(`/api/flows/${flow.id}/publish`, jsonOptions("POST", {}), "Versión publicada"); }
  async function simulate() { try { setSimulation(await api(`/api/flows/${flow.id}/simulate`, jsonOptions("POST", {}))); } catch (error) { show(error instanceof Error ? error.message : "No se pudo simular"); } }
  return <div className="flow-layout">
    <aside className="flow-list"><div className="list-head"><strong>Flujos</strong><button className="tiny-button" onClick={() => void mutate(`/api/flows/${flow.id}/clone`, jsonOptions("POST", {}), "Copia creada")}>＋</button></div>{data.flows.map((item) => <button key={item.id} className={`flow-row ${selected === item.id ? "active" : ""}`} onClick={() => select(item.id)}><span className="flow-symbol">⌘</span><span><strong>{item.name}</strong><small>v{item.activeVersion} publicada · v{item.draftVersion} borrador</small></span>{item.enabled && <i />}</button>)}</aside>
    <section className="flow-editor"><div className="editor-head"><div><p className="eyebrow">Borrador v{version}</p><h2>{definition.name}</h2><p>Los cambios no afectan conversaciones hasta publicar.</p></div><div className="button-row"><button className="button ghost" onClick={() => void simulate()}>Previsualizar</button><button className="button secondary" onClick={() => void save()}>Guardar borrador</button><button className="button primary" onClick={() => void publish()}>Publicar versión</button></div></div>
      <div className="editor-tabs">{[["identity", "General"], ["ai", "Inteligencia"], ["triggers", "Activadores"], ["messages", "Mensajes"], ["assets", "Archivos"], ["timing", "Tiempos"]].map(([id, label]) => <button key={id} className={section === id ? "active" : ""} onClick={() => setSection(id!)}>{label}</button>)}</div>
      <div className="editor-body">
        {section === "identity" && <div className="form-grid"><Field label="Nombre"><input value={definition.name} onChange={(e) => setDefinition({ ...definition, name: e.target.value })} /></Field><Field label="Slug"><input value={definition.slug} onChange={(e) => setDefinition({ ...definition, slug: e.target.value.replace(/\s+/g, "-").toLowerCase() })} /></Field><Field label="Producto"><input value={definition.product} onChange={(e) => setDefinition({ ...definition, product: e.target.value })} /></Field><div className="toggle-line"><input aria-label="Flujo habilitado" type="checkbox" checked={definition.enabled} onChange={(e) => setDefinition({ ...definition, enabled: e.target.checked })} /><span><strong>Flujo habilitado</strong><small>Puede asignarse a conversaciones nuevas.</small></span></div><div className="toggle-line"><input aria-label="Flujo predeterminado" type="checkbox" checked={definition.isDefault} onChange={(e) => setDefinition({ ...definition, isDefault: e.target.checked })} /><span><strong>Flujo predeterminado</strong><small>Se usa cuando ningún activador coincide.</small></span></div></div>}
        {section === "ai" && <div className="editor-section"><SectionIntro title="Equipo de inteligencia" text="La IA responde y extrae datos; el motor del flujo conserva siempre la autoridad sobre estados, entregas y pagos." /><div className="ai-config-grid"><div className="ai-config-card"><div className="ai-config-head"><span>✦</span><div><strong>Vendedor conversacional</strong><small>Resuelve dudas sin saltar compuertas</small></div><input aria-label="Vendedor IA habilitado" type="checkbox" checked={definition.ai!.sellerEnabled} onChange={(event) => updateAi({ sellerEnabled: event.target.checked })} /></div><Field label="Modelo"><input value={definition.ai!.sellerModel} onChange={(event) => updateAi({ sellerModel: event.target.value })} /></Field><MessageField label="Personalidad e instrucciones" value={definition.ai!.sellerInstructions} onChange={(value) => updateAi({ sellerInstructions: value })} /><MessageField label="Base de conocimiento autorizada" value={definition.ai!.knowledgeBase} onChange={(value) => updateAi({ knowledgeBase: value })} /><NumberField label="Longitud máxima" value={definition.ai!.maxReplyCharacters} unit="caracteres" onChange={(value) => updateAi({ maxReplyCharacters: value })} /></div><div className="ai-config-card"><div className="ai-config-head"><span>◈</span><div><strong>Analista de comprobantes</strong><small>Extrae monto, banco, fecha y referencia</small></div><input aria-label="Analista IA habilitado" type="checkbox" checked={definition.ai!.receiptEnabled} onChange={(event) => updateAi({ receiptEnabled: event.target.checked })} /></div><Field label="Modelo multimodal"><input value={definition.ai!.receiptModel} onChange={(event) => updateAi({ receiptModel: event.target.value })} /></Field><NumberField label="Umbral de aprobación" value={definition.receipt.approvalConfidence} unit="confianza · 0 a 1" step={0.05} onChange={(value) => setDefinition({ ...definition, receipt: { approvalConfidence: value } })} /><div className="ai-boundary"><strong>Separación obligatoria</strong><p>“Aprobado” significa que el documento parece legible y coherente. La conciliación bancaria real sólo la haces tú.</p></div></div></div></div>}
        {section === "triggers" && <div className="editor-section"><SectionIntro title="Palabras de activación" text="Seleccionan el flujo; nunca permiten saltar G1, G2 o G3." /><div className="rules">{definition.activationRules.map((rule, index) => <div className="rule" key={rule.id}><input type="checkbox" checked={rule.enabled} onChange={(e) => updateRule(index, { enabled: e.target.checked })} /><select value={rule.mode} onChange={(e) => updateRule(index, { mode: e.target.value as ActivationRule["mode"] })}><option value="contains">Contiene</option><option value="exact">Es exactamente</option><option value="starts_with">Empieza con</option><option value="regex">Expresión regular</option></select><input value={rule.value} onChange={(e) => updateRule(index, { value: e.target.value })} placeholder="Palabra o frase" /><button className="tiny-button danger-text" onClick={() => setDefinition({ ...definition, activationRules: definition.activationRules.filter((_, i) => i !== index) })}>×</button></div>)}</div><button className="button secondary" onClick={() => setDefinition({ ...definition, activationRules: [...definition.activationRules, { id: crypto.randomUUID(), mode: "contains", value: "", enabled: true }] })}>＋ Agregar activador</button></div>}
        {section === "messages" && <div className="editor-section"><SectionIntro title="Mensajes del flujo" text="El preview muestra exactamente lo que entrará a la bandeja de salida." /><MessageField label="G1 · Primera pregunta" value={definition.copy.gate1} onChange={(v) => updateCopy("gate1", v)} /><MessageField label="G2 · Explicación" value={definition.copy.gate2} onChange={(v) => updateCopy("gate2", v)} /><MessageField label="G3 · Acuerdo" value={definition.copy.gate3} onChange={(v) => updateCopy("gate3", v)} /><MessageField label="Instrucciones bancarias" value={definition.copy.paymentInstructions} onChange={(v) => updateCopy("paymentInstructions", v)} hint="Puedes usar variables como {{CLABE}}; el valor real se lee del entorno y nunca aparece en el dashboard." /><div className="form-split"><MessageField label="RM1 · 2 horas" value={definition.copy.remarketing1} onChange={(v) => updateCopy("remarketing1", v)} /><MessageField label="RM2 · 23 horas · cierre" value={definition.copy.remarketing2} onChange={(v) => updateCopy("remarketing2", v)} /></div><MessageField label="Comprobante aprobado" value={definition.copy.postReceiptSuccess} onChange={(v) => updateCopy("postReceiptSuccess", v)} /></div>}
        {section === "assets" && <div className="editor-section"><SectionIntro title="Archivos y audios" text="Los archivos se copian con permisos privados al directorio local de datos, fuera de Git." /><AssetGroup title="Después de G1" assets={definition.assets.afterGate1} update={(assets) => updateAssets("afterGate1", assets)} show={show} /><AssetGroup title="Después de G2" assets={definition.assets.afterGate2} update={(assets) => updateAssets("afterGate2", assets)} show={show} /><AssetGroup title="Entrega principal · exactamente 5" assets={definition.assets.deliveryBundle} update={(assets) => updateAssets("deliveryBundle", assets)} show={show} /></div>}
        {section === "timing" && <div className="editor-section"><SectionIntro title="Tiempos del acuerdo" text="RM1 y RM2 se calculan desde el momento real en que salen las instrucciones, no desde que se crea el borrador." /><div className="timing-grid"><NumberField label="Instrucciones" value={definition.timing.paymentDelayMinutes} unit="min después de 5/5" onChange={(value) => updateTiming("paymentDelayMinutes", value)} /><NumberField label="Remarketing 1" value={definition.timing.remarketing1Hours} unit="horas" onChange={(value) => updateTiming("remarketing1Hours", value)} /><NumberField label="Remarketing 2" value={definition.timing.remarketing2Hours} unit="horas · final" onChange={(value) => updateTiming("remarketing2Hours", value)} /><NumberField label="Confianza comprobante" value={definition.receipt.approvalConfidence} unit="0 a 1" step={0.05} onChange={(value) => setDefinition({ ...definition, receipt: { approvalConfidence: value } })} /></div><div className="timeline-visual"><span style={{ left: "0%" }}>Entrega</span><i style={{ left: "4%" }} /><span style={{ left: "8%" }}>+{definition.timing.paymentDelayMinutes}m<br />Instrucciones</span><i style={{ left: "26%" }} /><span style={{ left: "30%" }}>+{definition.timing.remarketing1Hours}h<br />RM1</span><i style={{ left: "84%" }} /><span style={{ left: "88%" }}>+{definition.timing.remarketing2Hours}h<br />RM2 final</span></div></div>}
      </div>
      {simulation && <div className="simulation-drawer"><div className="drawer-head"><div><p className="eyebrow">Simulación</p><h3>{simulation.flow}</h3></div><button className="tiny-button" onClick={() => setSimulation(null)}>×</button></div>{simulation.warnings?.map((warning: string) => <div className="inline-error" key={warning}>{warning}</div>)}<div className="simulation-steps">{simulation.steps?.map((step: any, index: number) => <div key={index}><span>{index + 1}</span><div><small>{step.at}</small><strong>{step.label}</strong><p>{step.content ?? `${step.assets?.length ?? 0} archivos`}</p></div></div>)}</div></div>}
    </section>
  </div>;

  function updateRule(index: number, patch: Partial<ActivationRule>) { const rules = [...definition!.activationRules]; rules[index] = { ...rules[index]!, ...patch }; setDefinition({ ...definition!, activationRules: rules }); }
  function updateCopy(key: string, value: string) { setDefinition({ ...definition!, copy: { ...definition!.copy, [key]: value } }); }
  function updateAssets(key: keyof FlowDefinition["assets"], value: FlowAsset[]) { setDefinition({ ...definition!, assets: { ...definition!.assets, [key]: value } }); }
  function updateTiming(key: keyof FlowDefinition["timing"], value: number) { setDefinition({ ...definition!, timing: { ...definition!.timing, [key]: value } }); }
  function updateAi(patch: Partial<NonNullable<FlowDefinition["ai"]>>) { setDefinition({ ...definition!, ai: { ...definition!.ai!, ...patch } }); }
}

function AssetGroup({ title, assets, update, show }: { title: string; assets: FlowAsset[]; update: (assets: FlowAsset[]) => void; show: (message: string) => void }) {
  async function upload(index: number, file: File) { try { const result = await fetch(`${API}/api/assets`, { method: "POST", headers: { "x-filename": file.name, "x-asset-kind": assets[index]!.kind }, body: file }); if (!result.ok) throw new Error("No se pudo cargar"); const payload = await result.json(); const next = [...assets]; next[index] = { ...next[index]!, path: payload.path, filename: payload.filename }; update(next); show(`${file.name} cargado`); } catch { show("No se pudo cargar el archivo"); } }
  return <div className="asset-group"><h3>{title}</h3>{assets.map((asset, index) => <div className={`asset-row ${asset.path ? "ready" : "missing"}`} key={asset.id}><span className="asset-icon">{asset.kind === "audio" ? "♫" : asset.kind === "image" ? "▧" : "▤"}</span><div><strong>{asset.label}</strong><small>{asset.filename ?? (asset.path ? "Configurado" : "Falta archivo")}</small></div><label className="button ghost file-button">{asset.path ? "Reemplazar" : "Cargar"}<input type="file" accept={asset.kind === "audio" ? "audio/*" : asset.kind === "image" ? "image/*" : ".pdf,application/pdf"} onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(index, file); }} /></label></div>)}</div>;
}

function SettingsPanel({ data, mutate }: { data: Bootstrap; mutate: (path: string, options?: RequestInit, message?: string) => Promise<void> }) {
  const [phone, setPhone] = useState("");
  const [label, setLabel] = useState("Mi teléfono QA");
  const [sessionId, setSessionId] = useState(data.settings.sessionId);
  return <div className="settings-grid"><section className="panel"><PanelTitle kicker="Cobertura" title="Quién puede activar el flujo" badge={<span className={`tag ${data.settings.contactPolicy === "all_inbound" ? "tag-ready" : ""}`}>{data.settings.contactPolicy === "all_inbound" ? "Público" : "QA"}</span>} /><p className="panel-copy">El modo público responde a cualquier número que escriba primero; nunca inicia conversaciones en frío.</p><div className="guard-list compact"><Guard title="Cualquier inbound" description="Acepta chats individuales entrantes de cualquier número." active={data.settings.contactPolicy === "all_inbound"} onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { contactPolicy: "all_inbound" }), "Cobertura pública activada")} /><Guard title="Sólo allowlist" description="Úsalo para QA cerrado antes de abrir el número." active={data.settings.contactPolicy === "allowlist"} onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { contactPolicy: "allowlist" }), "Cobertura limitada a QA")} /></div><div className="allow-form"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Etiqueta QA" /><input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="525512345678" inputMode="tel" /><button className="button secondary" onClick={async () => { await mutate("/api/allowlist", jsonOptions("POST", { label, contactRef: phone }), "Número QA agregado"); setPhone(""); }}>Agregar QA</button></div><div className="allow-list">{data.allowlist.map((item) => <div key={item.id}><span className={`mini-status ${item.enabled ? "on" : "off"}`} /><div><strong>{item.label}</strong><small>{item.contactMasked}</small></div><button className="tiny-button" onClick={() => void mutate(`/api/allowlist/${item.id}`, jsonOptions("PATCH", { enabled: !item.enabled }))}>{item.enabled ? "Pausar" : "Activar"}</button><button className="tiny-button danger-text" onClick={() => { if (window.confirm("¿Eliminar este número de QA?")) void mutate(`/api/allowlist/${item.id}`, { method: "DELETE" }); }}>×</button></div>)}{data.allowlist.length === 0 && <p className="muted">La lista es opcional en modo público.</p>}</div></section>
    <section className="panel"><PanelTitle kicker="Sesión" title="Identidad del dispositivo" /><Field label="Session ID"><div className="inline-field"><input value={sessionId} onChange={(e) => setSessionId(e.target.value.replace(/\s+/g, "-"))} /><button className="button secondary" onClick={() => void mutate("/api/settings", jsonOptions("PATCH", { sessionId }), "Session ID guardado")}>Guardar</button></div></Field><div className="notice"><strong>Usa un número dedicado.</strong><p>OpenWA es no oficial. La sesión vive en el volumen privado y el QR sólo debe mostrarse detrás del acceso protegido.</p></div></section>
    <section className="panel full ai-runtime"><PanelTitle kicker="Inteligencia" title="OpenAI · modo ahorro" badge={<span className={`tag ${data.ai.configured ? "tag-ready" : ""}`}>{data.ai.configured ? "Conectado" : "Falta secreto"}</span>} /><div className="runtime-grid"><div><span>Vendedor</span><strong>{data.ai.sellerModel}</strong><small>Sólo entra cuando las reglas deterministas detectan una pregunta.</small></div><div><span>Comprobantes</span><strong>{data.ai.receiptModel}</strong><small>Visión en detalle bajo; casos dudosos pasan a humano sin segunda llamada.</small></div><div><span>Tope vendedor</span><strong>8 llamadas / contacto / hora</strong><small>Configurable por secreto para contener abuso y costo.</small></div><div><span>API key</span><strong>{data.ai.keyHint ?? "No configurada"}</strong><small>Se lee exclusivamente del secreto OPENAI_API_KEY.</small></div></div></section>
    <section className="panel full"><PanelTitle kicker="Límites" title="Matriz de seguridad" /><div className="security-table"><div><span>Acceso</span><strong>HTTPS + contraseña</strong><small>Panel protegido en el servidor.</small></div><div><span>Contactos</span><strong>{data.settings.contactPolicy === "all_inbound" ? "Todo inbound individual" : "Allowlist estricta"}</strong><small>Nunca inicia conversaciones en frío ni procesa grupos.</small></div><div><span>Salida</span><strong>{data.settings.outboxMode === "preview" ? "Aprobación manual" : "Automática limitada"}</strong><small>Kill switch siempre disponible.</small></div><div><span>Datos</span><strong>Campos sensibles cifrados</strong><small>Contactos protegidos y volumen SQLite respaldable.</small></div></div></section>
  </div>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) { return <label className="field"><span>{label}</span>{children}</label>; }
function MessageField({ label, value, onChange, hint }: { label: string; value: string; onChange: (value: string) => void; hint?: string }) { return <label className="message-field"><span>{label}<em>{value.length} caracteres</em></span><textarea value={value} onChange={(e) => onChange(e.target.value)} />{hint && <small>{hint}</small>}</label>; }
function NumberField({ label, value, unit, step = 1, onChange }: { label: string; value: number; unit: string; step?: number; onChange: (value: number) => void }) { return <label className="number-field"><span>{label}</span><div><input type="number" value={value} step={step} min={0} onChange={(e) => onChange(Number(e.target.value))} /><small>{unit}</small></div></label>; }
function SectionIntro({ title, text }: { title: string; text: string }) { return <div className="section-intro"><h3>{title}</h3><p>{text}</p></div>; }
function Info({ label, value }: { label: string; value: string }) { return <div className="info-row"><span>{label}</span><strong>{value}</strong></div>; }
function StatusPill({ status, label }: { status: string; label?: string }) { const normalized = ["ready", "sent", "approved"].includes(status) ? "ready" : ["error", "failed", "disconnected"].includes(status) ? "error" : ["qr", "starting", "draft"].includes(status) ? "waiting" : "idle"; return <span className={`status-pill ${normalized}`}><i />{label ?? humanStatus(status)}</span>; }
function Empty({ title, text, compact }: { title: string; text: string; compact?: boolean }) { return <div className={`empty ${compact ? "compact" : ""}`}><span>◎</span><strong>{title}</strong><p>{text}</p></div>; }
function Loading() { return <div className="loading"><span /><span /><span /></div>; }
function Offline({ onRetry }: { onRetry: () => void }) { return <div className="offline-card"><span>⌁</span><h2>El motor operativo no está disponible</h2><p>Vibe Conversa necesita el servicio de automatización para leer y guardar información.</p><button className="button primary" onClick={onRetry}>Reintentar</button></div>; }

function sessionTitle(session: Session) { if (session.status === "ready") return session.provider === "simulator" ? "Simulador conectado" : "WhatsApp conectado"; if (session.status === "starting") return "Iniciando sesión…"; if (session.status === "error") return "No se pudo conectar"; return "Sin dispositivo vinculado"; }
function sessionDescription(session: Session) { if (session.status === "ready") return session.provider === "simulator" ? "Prueba el flujo completo sin usar un teléfono." : `Sesión ${session.sessionId} lista para recibir.`; return "Conecta un número secundario o trabaja primero con el simulador."; }
function humanStatus(status: string) { const map: Record<string, string> = { idle: "Sin conectar", starting: "Iniciando", qr: "Esperando QR", ready: "Listo", disconnected: "Desconectado", error: "Error", draft: "Por revisar", approved: "Aprobado", sent: "Enviado", failed: "Error", cancelled: "Cancelado" }; return map[status] ?? status; }
function humanState(state: string) { return state.replaceAll("_", " ").toLocaleLowerCase("es-MX").replace(/^./, (letter) => letter.toUpperCase()); }
function kindLabel(kind: string) { const map: Record<string, string> = { text: "Texto", media: "Archivo", bundle: "Entrega 5/5", payment_instructions: "Cobro" }; return map[kind] ?? kind; }
function previewPayload(payload: Record<string, any>) { if (payload.body) return payload.body; if (payload.bodyTemplate) return payload.bodyTemplate.replace(/{{[A-Z0-9_]+}}/g, "••••"); if (payload.label) return payload.label; if (payload.asset?.label) return payload.asset.label; return "Contenido preparado"; }
function relativeTime(timestamp: number) { const diff = Date.now() - timestamp; if (diff < 60_000) return "ahora"; if (diff < 3_600_000) return `hace ${Math.floor(diff / 60_000)}m`; if (diff < 86_400_000) return `hace ${Math.floor(diff / 3_600_000)}h`; return new Intl.DateTimeFormat("es-MX", { day: "numeric", month: "short" }).format(timestamp); }
function formatTime(timestamp: number) { return new Intl.DateTimeFormat("es-MX", { hour: "2-digit", minute: "2-digit" }).format(timestamp); }
function formatDateTime(timestamp: number) { return new Intl.DateTimeFormat("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(timestamp); }
function jsonOptions(method: string, body: unknown): RequestInit { return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }; }
async function api<T = any>(path: string, options?: RequestInit): Promise<T> { const response = await fetch(`${API}${path}`, { ...options, cache: "no-store" }); const payload = await response.json().catch(() => ({})); if (!response.ok) throw new Error(payload.error ?? `Error ${response.status}`); return payload as T; }

function normalizeFlowDefinition(value: FlowDefinition): FlowDefinition {
  return {
    ...value,
    ai: {
      sellerEnabled: value.ai?.sellerEnabled ?? true,
      sellerModel: value.ai?.sellerModel ?? "gpt-5-nano",
      sellerInstructions: value.ai?.sellerInstructions ?? "Responde como una asesora cálida, clara y honesta.",
      knowledgeBase: value.ai?.knowledgeBase ?? `Producto: ${value.product}.`,
      maxReplyCharacters: value.ai?.maxReplyCharacters ?? 520,
      receiptEnabled: value.ai?.receiptEnabled ?? true,
      receiptModel: value.ai?.receiptModel ?? "gpt-5-nano",
    },
  };
}
