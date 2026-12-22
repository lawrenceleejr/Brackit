# Vendored

- `tiny_http` 0.12.0 (MIT or Apache-2.0), unchanged except for one line in
  `src/util/task_pool.rs`: when several connections arrive at once, each now
  gets a thread. Upstream could leave one waiting until another closed, and a
  page or photo hung. `test/server.test.js` checks it.
