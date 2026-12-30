import { signal } from "nsh";
import { t } from "nsh/i18n";

export type WebOperation = "read" | "save" | "start" | "stop";

type Settings = {
  urls: string[];
  code?: string;
  port: number;
  hosts: string;
  allow: string;
  custom: boolean;
};
export function createWebSettings(
  currentScope: () => string,
  request: (params: { action: string; [key: string]: unknown }) => Promise<Settings>,
) {
  const webPort = signal(""),
    webScope = signal("");
  let generation = 0;
  function clearWebSettings() {
    generation++;
    webScope.set("");
    webPort.set("");
    webHosts.set("");
    webAllow.set("");
    webUrls.set([]);
    webCode.set("");
    customPassword.set(false);
    resetPassword.set(false);
    passwords.set([""]);
  }
  const webCode = signal(""),
    webUrls = signal<string[]>([]),
    webHosts = signal(""),
    webAllow = signal(""),
    customPassword = signal(false),
    resetPassword = signal(false),
    passwords = signal([""]);
  async function update(operation: WebOperation) {
    const save = operation === "save" || operation === "start";
    const portOnly = save && webUrls().length > 0;
    const enabled =
      operation === "start" || portOnly ? true : operation === "stop" ? false : undefined;
    const scope = currentScope(),
      version = generation;
    if (operation !== "read" && (!scope || webScope() !== scope)) throw Error(t("conflict"));
    const port = webPort(),
      hosts = webHosts(),
      allow = webAllow(),
      submitted = passwords(),
      reset = resetPassword();
    if (save && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))
      throw Error(t("invalid_port"));
    const entered = submitted.filter((p) => p.length > 0);
    const result = await request({
      action: "webControl",
      draftScope: scope,
      enabled,
      settings: portOnly
        ? { port: Number(port) }
        : save
          ? {
              port: Number(port),
              hosts,
              allow,
              passwords: reset ? [] : entered.length ? entered : undefined,
            }
          : undefined,
    });
    if (scope !== currentScope() || generation !== version) return;
    webUrls.set(result.urls);
    webCode.set(result.code ?? "");
    if (enabled !== false) {
      if (webPort() === port) webPort.set(String(result.port));
      if (portOnly) return;
      if (webHosts() === hosts) webHosts.set(result.hosts);
      if (webAllow() === allow) webAllow.set(result.allow);
      customPassword.set(result.custom);
      webScope.set(scope);
      if (resetPassword() === reset) resetPassword.set(false);
      if (passwords() === submitted) passwords.set([""]);
    }
  }
  return {
    webScope,
    webPort,
    webCode,
    webUrls,
    webHosts,
    webAllow,
    customPassword,
    resetPassword,
    passwords,
    clearWebSettings,
    update,
  };
}
