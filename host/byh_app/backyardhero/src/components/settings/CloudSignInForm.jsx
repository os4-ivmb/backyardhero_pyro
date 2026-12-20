import { useState } from "react";
import { Button } from "@/design";
import useCloudSyncStore from "@/store/useCloudSyncStore";

export default function CloudSignInForm({ onSuccess }) {
  const { status, login, pending } = useCloudSyncStore();
  const [error, setError] = useState("");

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError("");
    try {
      const account = await login(form.get("email"), form.get("password"));
      onSuccess?.(account);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      {status?.reauth && (
        <p role="alert" className="text-sm text-warn-fg">Your cloud session expired. Sign in again to reconnect.</p>
      )}
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-fg-secondary">Email</span>
        <input name="email" type="email" defaultValue={status?.email || ""} autoComplete="username" required
          className="px-3 h-11 bg-bg-base border border-border-subtle rounded-sm text-fg-primary text-base" />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-fg-secondary">Password</span>
        <input name="password" type="password" autoComplete="current-password" required
          className="px-3 h-11 bg-bg-base border border-border-subtle rounded-sm text-fg-primary text-base" />
      </label>
      {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
      <Button type="submit" variant="primary" disabled={!!pending} loading={pending === "login"}>
        {status?.reauth ? "Sign in again" : "Sign in"}
      </Button>
    </form>
  );
}
