import { cleanup, signal, Scroll, Text, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import { t } from "nsh/i18n";
import { Glyph, Tool } from "./Controls";

type Message = { id: number; time: string; title: string; detail: string; failed: boolean };

export function createMessages() {
  const items = signal<Message[]>([]),
    current = signal<Message | null>(null),
    open = signal(false),
    unread = signal(false),
    working = signal(false);
  let id = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timeout));
  function dismiss() {
    clearTimeout(timeout);
    current.set(null);
  }
  function notify(title: string, detail = "", failed = false) {
    const message = { id: ++id, time: new Date().toLocaleTimeString(), title, detail, failed };
    items.update((list) => [message, ...list.slice(0, 99)]);
    if (open()) return;
    unread.set(true);
    dismiss();
    current.set(message);
    timeout = setTimeout(dismiss, failed ? 6500 : 2800);
  }
  function show() {
    unread.set(false);
    dismiss();
    open.set(true);
  }
  function clear() {
    dismiss();
    items.set([]);
    unread.set(false);
  }
  return { items, current, working, open, unread, show, notify, dismiss, clear };
}

type Props = { center: ReturnType<typeof createMessages> };

export function MessageToast(props: Props & { inline?: boolean }) {
  const center = props.center;
  const message = center.current;
  return (
    <If when={(message() || center.working()) && !center.open()}>
      <View
        testID="message-toast"
        role={message()?.failed ? "alert" : "status"}
        accessibilityLiveRegion={message()?.failed ? "assertive" : "polite"}
        class={
          "flex-row items-center gap-2 border-border bg-background " +
          (props.inline
            ? "border-t px-3 py-2"
            : "absolute right-3 top-12 z-50 p-3 rounded-lg border shadow-lg")
        }
        style={props.inline ? undefined : { width: Math.min(320, windowSize().width - 24) }}
      >
        <Glyph icon={!message() ? "sync" : message()!.failed ? "warning" : "success"} />
        <View class={props.inline ? "flex-1 flex-row items-center gap-2" : "flex-1 gap-1"}>
          <Text class="text-sm font-semibold text-foreground">
            {message()?.title ?? t("working")}
          </Text>
          <If when={message()?.detail}>
            <Text class="text-xs text-muted-foreground shrink" style={{ numberOfLines: 3 }}>
              {message()?.detail}
            </Text>
          </If>
        </View>
        <If when={message()}>
          <Tool small label={t("dismiss")} icon="circlex" run={center.dismiss} />
        </If>
      </View>
    </If>
  );
}

export function MessageList(props: Props) {
  const center = props.center;
  return (
    <If when={center.open()}>
      <Dialog
        animation="fade"
        accessibilityLabel={t("messages")}
        backdropClass="bg-black/10"
        class="absolute top-11 right-2 rounded-xl border border-border bg-background shadow-xl"
        style={{
          width: Math.min(380, windowSize().width - 16),
          height: Math.min(460, windowSize().height - 56),
        }}
        onOpenChange={() => center.open.set(false)}
      >
        <View class="flex-row items-center gap-2 border-b border-border p-3">
          <Glyph icon="bell" />
          <Text class="flex-1 text-base font-semibold text-foreground">
            {t("messages")} · {center.items().length}
          </Text>
          <If when={center.items().length}>
            <Tool label={t("clear_messages")} icon="trash" run={center.clear} />
          </If>
          <Tool label={t("close")} icon="circlex" run={() => center.open.set(false)} />
        </View>
        <If when={!center.items().length}>
          <View class="flex-1 items-center justify-center gap-2">
            <Glyph icon="bell" />
            <Text class="text-sm text-muted-foreground">{t("no_messages")}</Text>
          </View>
        </If>
        <Scroll class={center.items().length ? "flex-1" : "hidden"}>
          <Each of={center.items()} key={(m) => m.id}>
            {(m) => (
              <View class="flex-row items-start gap-3 border-b border-border p-4">
                <Glyph icon={m().failed ? "warning" : "success"} />
                <View class="flex-1 gap-1">
                  <View class="flex-row gap-2 items-center">
                    <Text class="flex-1 text-sm font-semibold text-foreground">{m().title}</Text>
                    <Text class="text-xs text-muted-foreground">{m().time}</Text>
                  </View>
                  <If when={m().detail}>
                    <Text class="text-sm text-muted-foreground">{m().detail}</Text>
                  </If>
                </View>
                <Tool
                  small
                  label={t("delete")}
                  icon="circlex"
                  run={() =>
                    center.items.update((list) => list.filter((entry) => entry.id !== m().id))
                  }
                />
              </View>
            )}
          </Each>
        </Scroll>
      </Dialog>
    </If>
  );
}
