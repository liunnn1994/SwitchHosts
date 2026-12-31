import { colorScheme, Image, Text, View } from "nsh";
import { MenuItem, Tooltip } from "nsh/base";
import { icons } from "./icons";

type Button = {
  icon: keyof typeof icons;
  label: string;
  run: () => void;
  selected?: boolean;
};
export function Glyph(p: {
  icon: keyof typeof icons;
  active?: boolean;
  danger?: boolean;
  inverse?: boolean;
  small?: boolean;
}) {
  return (
    <Image
      src={icons[p.icon]}
      class={p.small ? "size-4" : "size-5"}
      style={{
        tintColor: p.inverse
          ? "#ffffff"
          : p.danger || p.icon === "warning"
            ? colorScheme() === "dark"
              ? "#ff9bad"
              : "#b22540"
            : p.active
              ? colorScheme() === "dark"
                ? "#93c5fd"
                : "#1d4ed8"
              : colorScheme() === "dark"
                ? "#e6e9ed"
                : "#272b31",
      }}
    />
  );
}
export function Tool(p: Button & { small?: boolean; rail?: boolean; disabled?: boolean }) {
  return (
    <View
      role="button"
      focusable
      disabled={p.disabled}
      accessibilityLabel={p.label}
      accessibilityState={{ pressed: p.selected }}
      tooltip={
        <Tooltip
          placement={p.rail ? "right" : "top"}
          offset={8}
          margin={8}
          delay={300}
          class="rounded-md bg-slate-900 dark:bg-slate-100 px-3 py-2 shadow-md"
          style={{ maxWidth: 260 }}
        >
          <Text class="text-sm text-white dark:text-slate-900">{p.label}</Text>
        </Tooltip>
      }
      onPress={() => p.run()}
      class={
        (p.small ? "size-6 " : "size-8 ") +
        "items-center justify-center rounded-md disabled:opacity-50 focus-visible:bg-blue-500/20 " +
        (p.selected
          ? p.icon === "warning"
            ? "bg-rose-500/15"
            : "bg-blue-500/15"
          : "hover:bg-foreground/10 active:bg-blue-500/15")
      }
    >
      <Glyph icon={p.icon} active={p.selected} small={p.small} />
    </View>
  );
}
export function Choice(p: Button & { danger?: boolean; disabled?: boolean }) {
  return (
    <MenuItem
      accessibilityLabel={p.label}
      destructive={p.danger}
      disabled={p.disabled}
      onSelect={() => {
        if (!p.disabled) p.run();
      }}
      class="flex-row items-center gap-2 px-3 py-2 rounded-md hover:bg-muted disabled:opacity-50"
    >
      <Glyph icon={p.icon} danger={p.danger} small />
      <Text
        class={p.danger ? "text-sm text-rose-600 dark:text-rose-400" : "text-sm text-foreground"}
      >
        {p.label}
      </Text>
    </MenuItem>
  );
}
