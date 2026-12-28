import { assert, describe, it } from "@effect/vitest";

import { DateTime } from "../host.ts";
import {
  latestDue,
  minuteOf,
  nextDue,
  parseSchedule,
  ruleInWords,
  scheduleName,
  type TimedSchedule,
  wallClock,
} from "./schedule.ts";

const file = (matter: string, body = "Morning pass.") => `---\n${matter}\n---\n${body}\n`;

describe("parseSchedule", () => {
  const valid: ReadonlyArray<readonly [matter: string, words: string]> = [
    ['timezone: America/New_York\ntime: "09:00"', "every day 09:00"],
    ["timezone: America/New_York\ntime: 09:00", "every day 09:00"],
    ["timezone: UTC\ntime: '23:59'\ndays: [mon, tue, wed, thu, fri]", "weekdays 23:59"],
    ["timezone: UTC\ntime: 07:30\ndays: [sun, sat]", "weekends 07:30"],
    ['timezone: UTC\ntime: 07:30\ndays: ["fri", mon]', "mon, fri 07:30"],
    ["timezone: UTC\ntime: 00:00\ndays: [mon, tue, wed, thu, fri, sat, sun]", "every day 00:00"],
    ["timezone: Europe/Berlin\ntime: 10:00\ndate: 2026-11-12", "once, 12 Nov 10:00"],
    ["timezone: UTC\nevery: 15m", "every 15m"],
    ["\ntimezone: UTC\n\nevery: 12h\n", "every 12h"],
  ];
  it.each(valid)("reads %j as %j", (matter, words) => {
    const parsed = parseSchedule("standup", file(matter));
    if (!parsed.ok || parsed.schedule.under !== undefined) return assert.fail("no timed schedule");
    assert.strictEqual(ruleInWords(parsed.schedule.rule), words);
  });

  it("keeps the body, trimmed, as the message, and the timezone as written", () => {
    const parsed = parseSchedule(
      "standup",
      "---\r\ntimezone: Asia/Tokyo\r\ntime: 09:00\r\n---\r\n\r\nTriage.\r\nThen brief me.\r\n\r\n",
    );
    assert.deepInclude(parsed.ok ? parsed.schedule : {}, {
      name: "standup",
      timezone: "Asia/Tokyo",
      text: "Triage.\r\nThen brief me.",
    });
  });

  it("reads `to` as the channel a run lands in, any channel's slug, none where absent", () => {
    const to = (matter: string) => {
      const parsed = parseSchedule("standup", file(matter));
      return parsed.ok ? parsed.schedule.to : parsed.problem;
    };
    assert.strictEqual(to("timezone: UTC\ntime: 09:00"), undefined);
    assert.strictEqual(to("timezone: UTC\ntime: 09:00\nto: user"), "user");
    assert.strictEqual(to("timezone: UTC\nevery: 1h\nto: work"), "work");
    assert.strictEqual(to('timezone: UTC\ntime: 09:00\nto: "work"'), "work");
    assert.strictEqual(to("timezone: UTC\nevery: 1h\nto: release-42"), "release-42");
    assert.strictEqual(to(`timezone: UTC\nevery: 1h\nto: ${"a".repeat(51)}`), "a".repeat(51));
  });

  it("reads `title` as one line of free text, an empty one as none, and a schedule valid either way", () => {
    const title = (matter: string) => {
      const parsed = parseSchedule("standup", file(matter));
      return parsed.ok ? parsed.schedule.title : parsed.problem;
    };
    assert.strictEqual(title("timezone: UTC\ntime: 09:00"), undefined);
    assert.strictEqual(
      title("timezone: UTC\ntime: 09:00\ntitle: Morning stand-up, all hands"),
      "Morning stand-up, all hands",
    );
    assert.strictEqual(
      title('timezone: UTC\nevery: 1h\ntitle: "Inbox: new mail"'),
      "Inbox: new mail",
    );
    assert.strictEqual(title("timezone: UTC\nevery: 1h\ntitle:"), undefined);
    assert.strictEqual(title('timezone: UTC\nevery: 1h\ntitle: ""'), undefined);
    assert.strictEqual(title('timezone: UTC\nevery: 1h\ntitle: "   "'), undefined);
  });

  it("reads `run` as a watcher's command, as written, and none where absent", () => {
    const command = (matter: string) => {
      const parsed = parseSchedule("mail", file(matter));
      return parsed.ok ? parsed.schedule.command : parsed.problem;
    };
    assert.strictEqual(command("timezone: UTC\nevery: 15m"), undefined);
    assert.strictEqual(
      command("timezone: UTC\nevery: 15m\nrun: ./mail/watch.sh --new"),
      "./mail/watch.sh --new",
    );
    assert.strictEqual(
      command('timezone: UTC\ntime: 09:00\nrun: "echo \\"a: b\\""'),
      'echo "a: b"',
    );
  });

  it("reads `on` with the path it follows, `under`, and its command", () => {
    const parsed = parseSchedule(
      "hear",
      file("timezone: UTC\non: monore.changed\nunder: /anton/chat/\nto: chat\nrun: ./hear.sh"),
    );
    assert.deepInclude(parsed.ok ? parsed.schedule : {}, {
      timezone: "UTC",
      under: "/anton/chat/",
      to: "chat",
      command: "./hear.sh",
    });
    assert.isFalse(parsed.ok && "rule" in parsed.schedule);
  });

  // Strict on purpose: a typo, or a key nobody implements, must not run as something else.
  const invalid: ReadonlyArray<readonly [name: string, text: string, problem: RegExp]> = [
    ["Standup", file("timezone: UTC\ntime: 09:00"), /lowercase letters, digits and hyphens/],
    ["stand_up", file("timezone: UTC\ntime: 09:00"), /lowercase letters/],
    ["standup", "timezone: UTC\ntime: 09:00\n\nHello", /front matter/],
    ["standup", "---\ntimezone: UTC\ntime: 09:00\nHello", /front matter/],
    ["standup", file("timezone: UTC\ntime: 09:00\nenabled: false"), /`enabled` is no key/],
    ["standup", file("timezone: UTC\ntme: 09:00"), /`tme` is no key/],
    ["standup", file("timezone: UTC\ntime: 09:00\ntime: 10:00"), /`time` is given twice/],
    ["standup", file("timezone: UTC\ntime: 09:00\ndays:\n  - mon"), /line "  - mon"/],
    ["standup", file("timezone: UTC\n# a comment\ntime: 09:00"), /line "# a comment"/],
    ["standup", file("time: 09:00"), /no `timezone`/],
    ["standup", file("timezone: Mars/Olympus\ntime: 09:00"), /no IANA time zone/],
    ["standup", file("timezone: UTC\ntime: 09:00", "  \n"), /its message.* is empty/],
    ["standup", file("timezone: UTC"), /neither `time` nor `every`/],
    ["standup", file("timezone: UTC\ntime: 09:00\nevery: 1h"), /both `time` and `every`/],
    ["standup", file("timezone: UTC\nevery: 1h\ndays: [mon]"), /go with `time`/],
    ["standup", file("timezone: UTC\nevery: 1h\ndate: 2026-11-12"), /go with `time`/],
    ["standup", file("timezone: UTC\nevery: 45m"), /`every` "45m" is not one of 15m, 30m, 1h/],
    ["standup", file("timezone: UTC\nevery: 24h"), /`every` "24h"/],
    ["standup", file("timezone: UTC\nevery: 5m"), /`every` "5m"/],
    ["standup", file("timezone: UTC\nevery: 1m"), /`every` "1m"/],
    ["standup", file("timezone: UTC\ntime: 9:00"), /`time` "9:00" is not HH:MM/],
    ["standup", file("timezone: UTC\ntime: 24:00"), /`time` "24:00"/],
    ["standup", file("timezone: UTC\ntime: 09:60"), /`time` "09:60"/],
    [
      "standup",
      file("timezone: UTC\ntime: 09:00\ndays: [mon]\ndate: 2026-11-12"),
      /both `days` and `date`/,
    ],
    ["standup", file("timezone: UTC\ntime: 09:00\ndate: 2026-02-30"), /`date` "2026-02-30"/],
    ["standup", file("timezone: UTC\ntime: 09:00\ndate: 12/11/2026"), /`date` "12\/11\/2026"/],
    ["standup", file("timezone: UTC\ntime: 09:00\ndays: mon"), /`days` "mon" is not a list/],
    ["standup", file("timezone: UTC\ntime: 09:00\ndays: []"), /`days` "\[\]"/],
    ["standup", file("timezone: UTC\ntime: 09:00\ndays: [monday]"), /`days` "\[monday\]"/],
    ["standup", file("timezone: UTC\ntime: 09:00\ndays: [mon, mon]"), /each once/],
    [
      "standup",
      file("timezone: UTC\ntime: 09:00\nto: Work"),
      /`to` "Work" is no channel's slug: lowercase letters, digits and hyphens/,
    ],
    ["standup", file("timezone: UTC\ntime: 09:00\nto: -work"), /`to` "-work" is no channel's/],
    ["standup", file("timezone: UTC\ntime: 09:00\nto: my work"), /`to` "my work" is no/],
    ["standup", file(`timezone: UTC\ntime: 09:00\nto: ${"a".repeat(52)}`), /is no channel's/],
    ["standup", file("timezone: UTC\ntime: 09:00\nto:"), /`to` "" is no channel's/],
    ["standup", file("timezone: UTC\ntime: 09:00\nto: work\nto: user"), /`to` is given twice/],
    ["standup", file("timezone: UTC\nevery: 15m\nrun:"), /`run` is empty/],
    ["standup", file('timezone: UTC\nevery: 15m\nrun: "  "'), /`run` is empty/],
    ["standup", file("timezone: UTC\nevery: 15m\nrun: a\nrun: b"), /`run` is given twice/],
    ["hear", file("timezone: UTC\non: monore.changed\nrun: cat"), /`on` and no `under`/],
    ["hear", file("timezone: UTC\nunder: /a\nrun: cat"), /`under` and no `on`/],
    ["hear", file("timezone: UTC\nevery: 1h\nunder: /a\nrun: cat"), /`under` and no `on`/],
    ["hear", file("timezone: UTC\non: monore.changed\nunder: /a"), /`on` and no `run`/],
    [
      "hear",
      file("timezone: UTC\non: pult.timers.due\nunder: /a\nrun: cat"),
      /`on` "pult.timers.due" is not monore.changed/,
    ],
    [
      "hear",
      file("timezone: UTC\non: monore.changed\nunder: ~/a\nrun: cat"),
      /`under` "~\/a" is no path from monore's root/,
    ],
    ...["time: 09:00", "every: 1h", "days: [mon]", "date: 2026-11-12"].map(
      (line) =>
        [
          "hear",
          file(`timezone: UTC\non: monore.changed\nunder: /a\nrun: cat\n${line}`),
          new RegExp(`both \`on\` and \`${line.split(":")[0]}\``),
        ] as const,
    ),
  ];
  it.each(invalid)("finds %j %j no schedule", (name, text, expected) => {
    const parsed = parseSchedule(name, text);
    assert.isFalse(parsed.ok);
    if (!parsed.ok) assert.match(parsed.problem, expected);
  });
});

describe("scheduleName", () => {
  it("is the name of a .md file without it, and none for any other", () => {
    assert.strictEqual(scheduleName("standup.md"), "standup");
    assert.strictEqual(scheduleName("Standup.md"), "Standup");
    assert.strictEqual(scheduleName(".md"), undefined);
    assert.strictEqual(scheduleName(".#standup.md"), undefined);
    assert.strictEqual(scheduleName(".standup.md"), undefined);
    assert.strictEqual(scheduleName("standup.md.swp"), undefined);
    assert.strictEqual(scheduleName("notes.txt"), undefined);
  });
});

const schedule = (matter: string): TimedSchedule => {
  const parsed = parseSchedule("s", file(matter));
  if (!parsed.ok) throw new Error(parsed.problem);
  if (parsed.schedule.under !== undefined) throw new Error("It names no time.");
  return parsed.schedule;
};
const ms = (iso: string) => Date.parse(iso);
const isoOf = (at: number | undefined) =>
  at === undefined ? undefined : DateTime.formatIso(DateTime.makeUnsafe(at));
const dues = (s: TimedSchedule, at: string) => ({
  latest: isoOf(latestDue(s, ms(at))),
  next: isoOf(nextDue(s, ms(at))),
});

// New York leaves daylight saving at 02:00 on 2026-11-01, back to 01:00, and enters it at 02:00
// on 2026-03-08, on to 03:00. 2026-11-10 is a Tuesday.
describe("latestDue and nextDue", () => {
  it("daily, around the end of daylight saving", () => {
    const daily = schedule("timezone: America/New_York\ntime: 09:00");
    assert.deepStrictEqual(dues(daily, "2026-11-10T15:00:00Z"), {
      latest: "2026-11-10T14:00:00.000Z",
      next: "2026-11-11T14:00:00.000Z",
    });
    // On the day it ends, 09:00 is in standard time; the day before in daylight time.
    assert.deepStrictEqual(dues(daily, "2026-11-01T12:00:00Z"), {
      latest: "2026-10-31T13:00:00.000Z",
      next: "2026-11-01T14:00:00.000Z",
    });
    // At the due minute itself, it is the latest.
    assert.strictEqual(dues(daily, "2026-11-10T14:00:00Z").latest, "2026-11-10T14:00:00.000Z");
  });

  it("on days, across a week", () => {
    const mondaysAndFridays = schedule("timezone: America/New_York\ntime: 09:00\ndays: [mon, fri]");
    assert.deepStrictEqual(dues(mondaysAndFridays, "2026-11-10T15:00:00Z"), {
      latest: "2026-11-09T14:00:00.000Z",
      next: "2026-11-13T14:00:00.000Z",
    });
    const sundays = schedule("timezone: America/New_York\ntime: 09:00\ndays: [sun]");
    assert.deepStrictEqual(dues(sundays, "2026-11-08T13:59:00Z"), {
      latest: "2026-11-01T14:00:00.000Z",
      next: "2026-11-08T14:00:00.000Z",
    });
  });

  it("once, before and after its time", () => {
    const once = schedule("timezone: America/New_York\ntime: 10:00\ndate: 2026-11-12");
    assert.deepStrictEqual(dues(once, "2026-11-12T14:59:00Z"), {
      latest: undefined,
      next: "2026-11-12T15:00:00.000Z",
    });
    assert.deepStrictEqual(dues(once, "2026-11-20T00:00:00Z"), {
      latest: "2026-11-12T15:00:00.000Z",
      next: undefined,
    });
  });

  it("every, from midnight in the zone, the repeated hour once", () => {
    const twoHours = schedule("timezone: America/New_York\nevery: 2h");
    assert.deepStrictEqual(dues(twoHours, "2026-11-10T15:30:00Z"), {
      latest: "2026-11-10T15:00:00.000Z",
      next: "2026-11-10T17:00:00.000Z",
    });
    // 22:00 then midnight, across the date.
    assert.deepStrictEqual(dues(twoHours, "2026-11-11T04:30:00Z"), {
      latest: "2026-11-11T03:00:00.000Z",
      next: "2026-11-11T05:00:00.000Z",
    });
    // 01:00 is the earlier of its two instants; 01:30 standard time is past it.
    const hourly = schedule("timezone: America/New_York\nevery: 1h");
    assert.deepStrictEqual(dues(hourly, "2026-11-01T06:30:00Z"), {
      latest: "2026-11-01T05:00:00.000Z",
      next: "2026-11-01T07:00:00.000Z",
    });
    const quarterly = schedule("timezone: America/New_York\nevery: 15m");
    assert.deepStrictEqual(dues(quarterly, "2026-11-11T04:59:30Z"), {
      latest: "2026-11-11T04:45:00.000Z",
      next: "2026-11-11T05:00:00.000Z",
    });
    assert.deepStrictEqual(dues(quarterly, "2026-11-01T06:30:00Z"), {
      latest: "2026-11-01T05:45:00.000Z",
      next: "2026-11-01T07:00:00.000Z",
    });
  });

  it("a time in the spring gap is the instant after it", () => {
    const daily = schedule("timezone: America/New_York\ntime: 02:30");
    assert.deepStrictEqual(dues(daily, "2026-03-08T12:00:00Z"), {
      latest: "2026-03-08T07:30:00.000Z",
      next: "2026-03-09T06:30:00.000Z",
    });
    const halfHourly = schedule("timezone: America/New_York\nevery: 30m");
    assert.deepStrictEqual(dues(halfHourly, "2026-03-08T06:45:00Z"), {
      latest: "2026-03-08T06:30:00.000Z",
      next: "2026-03-08T07:00:00.000Z",
    });
  });
});

describe("minuteOf and wallClock", () => {
  it("floors to the minute, and shows an instant on the zone's clock", () => {
    assert.strictEqual(minuteOf(ms("2026-11-10T12:00:59.999Z")), ms("2026-11-10T12:00:00Z"));
    const zone = schedule("timezone: America/Argentina/Buenos_Aires\ntime: 09:00").zone;
    assert.strictEqual(wallClock(zone, ms("2026-11-10T12:00:00Z")), "2026-11-10 09:00");
  });
});
