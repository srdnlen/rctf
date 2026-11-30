# Advent of Cyber

Advent of Cyber is an extra event that runs beside the regular jeopardy CTF. It is a calendar of 25 doors: one challenge per day, and each door opens 24 hours after the previous one.

- Players find it at `/advent/calendar`, with its own scoreboard at `/advent/scores`.
- Solves and scores are separate from jeopardy, and advent results are not part of the CTFtime export.
- Advent challenges always use decay scoring.
- A challenge's mode (jeopardy or advent) can be changed at any time; its solves move to the other scoreboard.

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

[Konata](https://github.com/project-sekai-ctf/konata) has no field for the mode or the advent day, so every challenge it creates starts as jeopardy. Turn it into an advent door once; later syncs keep the mode and the day.

**1. Sync as usual:**

```bash
kona sync advent/day-01
```

**2. Make it a door:** in **Admin → Challenges**, open the challenge, set **Mode** to _Advent of Cyber_, pick the **Advent day** and save.

Until step 2 the challenge is a normal jeopardy challenge. If jeopardy is already running, players can see it there in the meantime. To avoid that, set the mode before the first sync through the API. Pin the ID in `kona.yaml` with `overrideId: advent-day-01`, then reserve it with the admin team token (Konata's `rctf.teamToken`):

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

Notes:

- The release time comes from the day. Any `releaseTime` in `kona.yaml` is ignored for advent challenges.
- Each day can hold only one challenge.
- Advent challenges must use decay scoring, so a dynamic-scoring challenge can't become a door.

You can also create advent challenges by hand in **Admin → Challenges**: pick _Advent of Cyber_ as the mode and choose a day.
