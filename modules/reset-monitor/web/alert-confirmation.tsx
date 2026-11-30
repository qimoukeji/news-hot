import { useEffect, useState } from "react";

export const meta = () => [{ title: "Confirm your email subscription" }, { name: "robots", content: "noindex" }, { name: "referrer", content: "no-referrer" }];

export default function AlertConfirmation() {
  const [token, setToken] = useState<string>();
  const [state, setState] = useState<"ready" | "sending" | "confirmed" | "invalid" | "unsubscribed" | "failed">("ready");
  useEffect(() => {
    const value = new URLSearchParams(location.hash.slice(1)).get("token");
    if (!value) { setState("invalid"); return; }
    setToken(value);
  }, []);

  async function confirm() {
    if (!token || state === "sending") return;
    setState("sending");
    try {
      const response = await fetch("/api/reset-alerts/email/confirm", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      if (response.ok) {
        history.replaceState(null, "", location.pathname);
        setToken(undefined);
        setState("confirmed");
      } else setState(response.status === 400 ? "invalid" : response.status === 409 ? "unsubscribed" : "failed");
    } catch { setState("failed"); }
  }

  const messages = {
    ready: "Confirm to receive email updates for the platform you selected.",
    sending: "Confirming your subscription…",
    confirmed: "Your email subscription is confirmed.",
    invalid: "This link is invalid or has expired. Request a new confirmation from the platform page.",
    unsubscribed: "You previously unsubscribed from all updates. Manage your preferences using a link in a previous email.",
    failed: "We could not confirm your subscription. Try again.",
  };
  return <section className="mx-auto max-w-lg space-y-4 rounded-card border border-line bg-surface p-6 text-ink" lang="en">
    <h1 className="text-[24px] font-semibold">Confirm your email subscription</h1>
    <p role="status">{messages[state]}</p>
    {token && (state === "ready" || state === "sending" || state === "failed") &&
      <button type="button" disabled={state === "sending"} onClick={confirm} className="rounded-full border border-line px-4 py-2 disabled:opacity-50">Confirm subscription</button>}
  </section>;
}
