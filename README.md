# vegeveil-map

A vegetarian map for Greater Paris (departments 75, 92, 93, 94).

- `veggie-map/`: the app (static ES modules and MapLibre). See `veggie-map/README.md`.
- `veggie-server/`: the server (Node 22, standard library only): daily venue list, departures, feedback. See `veggie-server/README.md`.

Tests: `node --test veggie-server/test/` and `node veggie-map/dev/test-*.mjs`.
