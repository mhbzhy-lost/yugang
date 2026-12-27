import assert from "node:assert/strict";
import { test } from "node:test";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN, appendHostTailLine, wrapSystemReminder } from "../src/index.ts";

test("常量与包壳", () => {
  assert.equal(SYSTEM_REMINDER_OPEN, "<system-reminder>");
  assert.equal(SYSTEM_REMINDER_CLOSE, "</system-reminder>");
  assert.equal(wrapSystemReminder("a\n\n b "), "<system-reminder>\na\nb\n</system-reminder>");
  assert.equal(wrapSystemReminder(["a", "b\n", "c"]), "<system-reminder>\na\nb\nc\n</system-reminder>");
  assert.equal(wrapSystemReminder("", { kind: "round", id: "x" }), "");
  assert.equal(wrapSystemReminder("a", { kind: "style" }), '<system-reminder kind="style">\na\n</system-reminder>');
  assert.equal(wrapSystemReminder("a", { id: 'q"r' }), '<system-reminder id="q&quot;r">\na\n</system-reminder>');
});

test("appendHostTailLine 语义", () => {
  assert.equal(appendHostTailLine(undefined, "", "H"), undefined);
  assert.equal(appendHostTailLine(undefined, "x\ny", "H"), "H\nx y");
  assert.equal(appendHostTailLine("H\na", "b", "H"), "H\na\nb");
  assert.equal(appendHostTailLine("H\na\nF", "b", "H", "F"), "H\na\nb\nF");
  assert.equal(appendHostTailLine("OTHER\na", "b", "H"), "H\nOTHER\na\nb");
  assert.throws(() => appendHostTailLine(undefined, "x", "  "), /header/);
});
