import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { PublicAlertConfig } from "../backend/alert-config.ts";

const button = "inline-flex min-h-9 items-center rounded-full border border-line px-4 text-[13px] font-medium text-ink hover:bg-bg-sunk disabled:opacity-50";

export function AlertControls({ platform }: { platform: string }) {
  const [channels, setChannels] = useState<PublicAlertConfig | null>(null);
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useId();
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/reset-alerts/config", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then((value: PublicAlertConfig | null) => { if (!controller.signal.aborted) setChannels(value); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  const showEmail = channels?.email[platform];
  const telegram = channels?.telegram[platform];
  if (!showEmail && !telegram) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/reset-alerts/email", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), platforms: [platform] }) });
      if (response.ok) {
        setEmail("");
        setMessage("确认邮件已发送，请查收并完成确认。");
      } else if (response.status === 429) {
        const seconds = Number(response.headers.get("Retry-After") ?? 600);
        setMessage(`申请过于频繁，请在 ${Math.max(1, Math.ceil(seconds / 60))} 分钟后重试。`);
      } else setMessage("暂时无法发送确认邮件，请稍后重试。");
    } catch { setMessage("暂时无法发送确认邮件，请稍后重试。"); }
    finally { setBusy(false); }
  }

  return <div className="mt-3 flex flex-wrap items-center gap-2">
    {showEmail && <>
      <button className={button} ref={trigger} type="button" onClick={() => { setMessage(""); dialog.current?.showModal(); }}>邮件订阅</button>
      <dialog ref={dialog} aria-labelledby={title} onClose={() => trigger.current?.focus()}
        className="m-auto w-[min(92vw,380px)] rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-black/40">
        <form onSubmit={submit} className="space-y-4">
          <h2 id={title} className="text-[18px] font-semibold">邮件订阅</h2>
          <label className="block text-[13px]">邮箱
            <input autoFocus type="email" autoComplete="email" required maxLength={254} value={email}
              onChange={event => setEmail(event.target.value)} className="mt-1 block w-full rounded-control border border-line bg-bg-sunk px-3 py-2" />
          </label>
          <p role="status" className="text-[13px] text-ink-3">{message}</p>
          <div className="flex justify-end gap-2">
            <button type="button" className={button} onClick={() => dialog.current?.close()}>关闭</button>
            <button type="submit" className={button} disabled={busy}>{busy ? "正在发送…" : "订阅"}</button>
          </div>
        </form>
      </dialog>
    </>}
    {telegram && <a className={button} href={telegram} target="_blank" rel="noopener noreferrer">Telegram</a>}
  </div>;
}
