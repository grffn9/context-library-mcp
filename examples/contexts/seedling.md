---
description: Seedling, a garden planting planner app (fictional example side project)
updated: 2026-12-05
---

# Seedling

## Goal

A small web app that tells home gardeners what to plant this week, based on their frost dates
and what they already grow. Done for v1 when ten beta testers use it through one spring.

## Current state

The planting calendar and frost-date lookup work. The weekly email is half built. Ten people
signed up for the beta; see the beta-testers sub-context.

## Decisions

- SQLite, not Postgres: one user per garden, and the whole app fits on one small server.
- Frost dates come from a public climate dataset, cached per ZIP code.

## People and links

- Repo: https://example.com/seedling
- Beta feedback lives in the beta-testers sub-context.

## Open questions

- Charge for v2, or keep it free and ask for donations?

## Next steps

- Finish the weekly email and send the first one on Jan 5.

## Log

- 2026-10-12: Context created.
- 2026-12-05: Planting calendar shipped to beta testers.
