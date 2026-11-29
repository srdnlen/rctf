# Advent of Cyber

Advent of Cyber is an extra event that runs beside the regular jeopardy CTF. It is a calendar of 25 doors: one challenge per day, and each door opens 24 hours after the previous one.

- Players find it at `/advent/calendar`, with its own scoreboard at `/advent/scores`.
- Solves and scores are separate from jeopardy, and advent results are not part of the CTFtime export.
- Advent challenges always use decay scoring.
- A challenge's mode (jeopardy or advent) is chosen when it is created and cannot be changed later.

## Turn it on

Set it in `rctf.d/` or from **Admin → Settings → Advent of Cyber**:

```yaml
modes:
  advent:
    enabled: true
    startTime: 1796079600000 # CTF start: December 1, 2026 00:00 Europe/Rome
    releaseTime: '17:00' # a new door every day at 17:00 UTC (18:00 in Rome)
```

Door 1 opens at the first `releaseTime` after `startTime`. The event ends 24 hours after door 25. In the Settings page both values are shown in your local time.

## Upload challenges with Konata

[Konata](https://github.com/project-sekai-ctf/konata) has no field for the mode or the advent day. A challenge it creates is a jeopardy challenge, and the mode can't be changed afterwards. So reserve each door's ID as an advent challenge first, then let Konata fill it in. Later syncs keep the mode and the day.

**1. Pin the challenge ID** in the challenge's `kona.yaml` with `overrideId`:

```yaml
challenges:
  - overrideId: advent-day-01
    category: web
    name: Santa's Leaky Sleigh
    author: elf
    description: The sleigh's telemetry endpoint leaks more than it should.
    flags:
      rctf: srdnlen{ho_ho_ho}
    scoring:
      initialValue: 500
      minimumValue: 100
```

**2. Reserve the ID as an advent door** (once per challenge). Use the same admin team token as Konata's `rctf.teamToken`:

```bash
RCTF=https://ctf.example.com
AUTH=$(curl -s -X POST "$RCTF/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"teamToken\":\"$TEAM_TOKEN\"}" | jq -r .data.authToken)

curl -s -X PUT "$RCTF/api/v2/admin/challs/advent-day-01" \
  -H "Authorization: Bearer $AUTH" \
  -H 'Content-Type: application/json' \
  -d '{"data":{"mode":"advent","adventDay":1,"hidden":true}}'
```

**3. Sync as usual:**

```bash
kona sync advent/day-01
```

Notes:

- The release time comes from the day. Any `releaseTime` in `kona.yaml` is ignored for advent challenges.
- Each day can hold only one challenge. To move a door, send the same `PUT` with just `{"data":{"adventDay":N}}`.
- If Konata synced a challenge before you reserved it, it is now a jeopardy challenge. Delete it, then follow the steps above.
- Dynamic scoring is rejected for advent challenges.

You can also create advent challenges by hand in **Admin → Challenges**: pick _Advent of Cyber_ as the mode and choose a day.
