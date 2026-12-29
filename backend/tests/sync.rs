//! PLAN.md § Integration tests → Sync integration tests (the push side):
//! repeats, 64-bit values on the wire, ordering, request-level 400s, the
//! device mark, 426, invalid values, conflicts, finishes and segments.

mod common;

use axum::http::StatusCode;
use chrono::{Duration, Utc};
use common::sync::{finish_op, grades, insert_cascade, positions, quiz_now, result, rows, Device, Setup};
use common::TestApp;
use serde_json::{json, Value};
use uuid::Uuid;

async fn app(pool: sqlx::PgPool) -> TestApp {
    TestApp::with(pool, &[("SYNC_RATE_PER_MINUTE", "100000")]).await
}

async fn device<'a>(app: &'a TestApp, name: &str) -> Device<'a> {
    let c = app.signed_in(name).await;
    let mut d = Device::new(c);
    d.sync(vec![]).await;
    d
}

/// A cascade of `count` questions for the device's user, pulled once.
async fn cascade(app: &TestApp, d: &mut Device<'_>, s: Setup) -> Setup {
    insert_cascade(app, d.client.user_id.unwrap(), &s).await;
    d.qrf.push(s.cascade_id);
    d.sync(vec![]).await;
    s
}

#[sqlx::test]
async fn a_repeated_operation_is_applied_once_with_the_same_result(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(4)).await;
    let mut ops = grades(&app, &mut d, s.source_id, 0, "CCMM").await;
    let (fin, _) = finish_op(&app, &mut d, s.source_id, "123456789").await;
    ops.push(fin.clone());
    let first = d.sync(ops).await;
    let r1 = result(&first, 4);
    assert_eq!(r1["outcome"], "descended");
    // The response was lost: the same finish again.
    let again = d.sync(vec![fin]).await;
    assert_eq!(result(&again, 0), r1, "the same result in every field");
    let quizzes: i64 = sqlx::query_scalar("SELECT count(*) FROM quizzes").fetch_one(app.db()).await.unwrap();
    assert_eq!(quizzes, 2, "applied once");
}

/// A finish whose seed and resulting hash are both above 2^63: stored as
/// negative BIGINTs, answered, pulled and repeated as unsigned decimal text;
/// the seed recognised as a later grade's attempt_seed.
/// A batch's grades and cursor moves leave exactly what each left when it
/// was applied alone, from less work: the cascade's row is written once for
/// them (it used to be once a grade), and they share one savepoint (it used
/// to be one each, a subtransaction apiece).
#[sqlx::test]
async fn a_batch_of_grades_writes_its_cascade_row_once_and_leaves_what_each_grade_left(pool: sqlx::PgPool) {
    use chrono::Timelike;
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(600)).await; // three chunks of questions
    sqlx::raw_sql(
        "CREATE TABLE wf_cascade_writes (n int);
         CREATE FUNCTION wf_count() RETURNS trigger AS $$
         BEGIN INSERT INTO wf_cascade_writes VALUES (1); RETURN NEW; END $$ LANGUAGE plpgsql;
         CREATE TRIGGER wf_count AFTER UPDATE ON cascades FOR EACH ROW EXECUTE FUNCTION wf_count();",
    )
    .execute(app.db())
    .await
    .unwrap();
    // A second device, up to date before the batch.
    let mut other = d.sibling(&app);
    other.qrf = d.qrf.clone();
    other.sync_all(vec![]).await;
    let q = quiz_now(&app, s.source_id).await;
    // Device times ahead of the row's own (and inside the five minutes a
    // device's clock may lead by), out of order: the latest is the third's.
    let base = Utc::now().with_nanosecond(0).unwrap();
    let grade = |d: &mut Device<'_>, idx: u32, g: &str, secs: i64| {
        let fields = json!({ "quiz_id": s.source_id, "attempt": q.attempt, "attempt_seed": q.seed, "question_idx": idx, "grade": g });
        d.op_at("grade", fields, base + Duration::seconds(secs))
    };
    let ops = vec![
        grade(&mut d, 0, "correct", 60),
        grade(&mut d, 300, "missed", 70),
        d.op("move_cursor", json!({ "quiz_id": s.source_id, "attempt": q.attempt, "attempt_seed": q.seed, "position": 2 })),
        grade(&mut d, 599, "correct", 180),
        grade(&mut d, 0, "missed", 120), // the first question regraded
        // Rejected, in the middle of the run: another attempt's.
        d.op("grade", json!({ "quiz_id": s.source_id, "attempt": q.attempt + 1, "attempt_seed": q.seed, "question_idx": 7, "grade": "correct" })),
        grade(&mut d, 301, "correct", 90),
    ];
    let r = d.sync(ops).await;
    assert_eq!(r.status, StatusCode::OK);
    let statuses: Vec<Value> = (0..7).map(|i| result(&r, i)["status"].clone()).collect();
    assert_eq!(statuses, ["applied", "applied", "applied", "applied", "applied", "rejected", "applied"].map(Value::from));
    assert_eq!(result(&r, 5)["reason"], "stale_attempt");
    let seq: i64 = r.json()["sync_seq"].as_str().unwrap().parse().unwrap();

    let writes: i64 = sqlx::query_scalar("SELECT count(*) FROM wf_cascade_writes").fetch_one(app.db()).await.unwrap();
    assert_eq!(writes, 1, "the cascade's row is written once for the batch's grades");
    let (activity, cascade_seq): (chrono::DateTime<Utc>, i64) =
        sqlx::query_as("SELECT last_activity_at, updated_seq FROM cascades WHERE id = $1").bind(s.cascade_id).fetch_one(app.db()).await.unwrap();
    assert_eq!((activity, cascade_seq), (base + Duration::seconds(180), seq), "the latest of the grades' times, and the request's sequence");
    let (correct, missed, cursor, quiz_activity, quiz_seq): (i32, i32, i32, chrono::DateTime<Utc>, i64) =
        sqlx::query_as("SELECT correct_count, missed_count, cursor, last_activity_at, updated_seq FROM quizzes WHERE id = $1")
            .bind(s.source_id)
            .fetch_one(app.db())
            .await
            .unwrap();
    assert_eq!((correct, missed, cursor, quiz_activity, quiz_seq), (2, 2, 2, base + Duration::seconds(180), seq));
    // One subtransaction wrote all three chunks: rows written under separate
    // savepoints carry separate transaction ids.
    let writers: i64 = sqlx::query_scalar("SELECT count(DISTINCT xmin::text) FROM quiz_cards WHERE quiz_id = $1 AND cards IS NOT NULL")
        .bind(s.source_id)
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!(writers, 1, "the batch's grades share one savepoint");

    // The other device's next pull has the cascade, the quiz and the four
    // graded questions: all three were stamped with this request's sequence.
    let (_, pages) = other.sync_all(vec![]).await;
    assert!(rows(&pages, "cascades").iter().any(|c| c["id"] == json!(s.cascade_id)), "the cascade is pulled");
    assert!(rows(&pages, "quizzes").iter().any(|c| c["id"] == json!(s.source_id)), "the quiz is pulled");
    let graded: usize = rows(&pages, "quiz_questions").iter().map(|g| g["question_idx"].as_array().unwrap().len()).sum();
    assert_eq!(graded, 4);
}

/// An operation that is neither a grade nor a cursor move finds the cascade's
/// row as the grades before it left it: here a trash, which stamps the row
/// itself, between two runs of grades (the second run rejected, in the Trash).
#[sqlx::test]
async fn the_cascade_row_is_written_before_an_operation_of_another_kind(pool: sqlx::PgPool) {
    use chrono::Timelike;
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(4)).await;
    sqlx::raw_sql(
        "CREATE TABLE wf_cascade_writes (at timestamptz, trashed boolean);
         CREATE FUNCTION wf_count() RETURNS trigger AS $$
         BEGIN INSERT INTO wf_cascade_writes VALUES (NEW.last_activity_at, NEW.trashed_at IS NOT NULL); RETURN NEW; END $$ LANGUAGE plpgsql;
         CREATE TRIGGER wf_count AFTER UPDATE ON cascades FOR EACH ROW EXECUTE FUNCTION wf_count();",
    )
    .execute(app.db())
    .await
    .unwrap();
    let q = quiz_now(&app, s.source_id).await;
    let base = Utc::now().with_nanosecond(0).unwrap();
    let grade = |d: &mut Device<'_>, idx: u32, secs: i64| {
        let fields = json!({ "quiz_id": s.source_id, "attempt": q.attempt, "attempt_seed": q.seed, "question_idx": idx, "grade": "correct" });
        d.op_at("grade", fields, base + Duration::seconds(secs))
    };
    let ops = vec![grade(&mut d, 0, 100), grade(&mut d, 1, 90), d.op("trash_cascade", json!({ "cascade_id": s.cascade_id })), grade(&mut d, 2, 200)];
    let r = d.sync(ops).await;
    assert_eq!(r.status, StatusCode::OK);
    let statuses: Vec<Value> = (0..4).map(|i| result(&r, i)["status"].clone()).collect();
    assert_eq!(statuses, ["applied", "applied", "applied", "rejected"].map(Value::from), "{:?}", r.json()["results"]);
    // The grades' write, then the trash's own; the rejected grade writes nothing.
    let writes: Vec<(chrono::DateTime<Utc>, bool)> =
        sqlx::query_as("SELECT at, trashed FROM wf_cascade_writes ORDER BY ctid").fetch_all(app.db()).await.unwrap();
    assert_eq!(writes.len(), 2, "{writes:?}");
    assert_eq!(writes[0], (base + Duration::seconds(100), false), "the trash found the row as the two grades left it");
    assert!(writes[1].1);
}

#[sqlx::test]
async fn sixty_four_bit_values_travel_as_unsigned_text(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let mut setup = Setup::new(3);
    setup.threshold = 100;
    let s = cascade(&app, &mut d, setup).await;
    // Find a miss set whose hash is above 2^63 (idx {1} or {2} or {1,2}).
    let big_seed = "18446744073709551557";
    let pos = positions(&app, s.source_id).await;
    let mut chosen = None;
    for mask in 1..7u32 {
        let misses: Vec<u32> = (0..3).filter(|i| mask & (1 << i) != 0).collect();
        if misses.len() < 3 && acrodont::cascade::order::questions_hash(&misses) > (1u64 << 63) {
            chosen = Some(misses);
            break;
        }
    }
    let misses = chosen.expect("a hash above 2^63 among the subsets");
    let marks: String = pos.iter().map(|i| if misses.contains(&(*i as u32)) { 'M' } else { 'C' }).collect();
    let mut ops = grades(&app, &mut d, s.source_id, 0, &marks).await;
    let (fin, new) = finish_op(&app, &mut d, s.source_id, big_seed).await;
    ops.push(fin.clone());
    let r = d.sync(ops).await;
    let res = result(&r, 3);
    let hash = acrodont::cascade::order::questions_hash(&misses).to_string();
    assert_eq!(res["new_quiz_questions_hash"], hash);
    let (seed, h): (i64, i64) = sqlx::query_as("SELECT shuffle_seed, questions_hash FROM quizzes WHERE id = $1")
        .bind(new)
        .fetch_one(app.db())
        .await
        .unwrap();
    assert!(seed < 0 && h < 0, "stored as two's-complement i64");
    // Pulled as unsigned text.
    let pulled = rows(&[r.json()], "quizzes");
    let row = pulled.iter().find(|q| q["id"] == json!(new)).unwrap();
    assert_eq!(row["shuffle_seed"], big_seed);
    assert_eq!(row["questions_hash"], hash);
    // Repeated: the same text.
    assert_eq!(result(&d.sync(vec![fin]).await, 0)["new_quiz_questions_hash"], hash);
    // The same seed as a later grade's attempt_seed is recognised.
    let idx = misses[0];
    let g = d.op("grade", json!({ "quiz_id": new, "attempt": 1, "attempt_seed": big_seed, "question_idx": idx, "grade": "correct" }));
    assert_eq!(result(&d.sync(vec![g]).await, 0)["status"], "applied");
}

#[sqlx::test]
async fn operations_apply_in_device_seq_order_and_a_rejection_does_not_stop_the_batch(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(3)).await;
    let q = quiz_now(&app, s.source_id).await;
    let pos = positions(&app, s.source_id).await;
    let g1 = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[0], "grade": "missed" }));
    let bad = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": "1", "question_idx": pos[1], "grade": "correct" }));
    let g2 = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[0], "grade": "correct" }));
    // Sent out of order: applied in device_seq order, so the later grade wins.
    let r = d.sync(vec![g2, bad, g1]).await;
    let res: Vec<String> = r.json()["results"].as_array().unwrap().iter().map(|x| x["status"].as_str().unwrap().to_owned()).collect();
    assert_eq!(res, ["applied", "rejected", "applied"]);
    assert_eq!(r.json()["results"][1]["reason"], "stale_attempt");
    let g: String = sqlx::query_scalar("SELECT grade::text FROM quiz_questions WHERE quiz_id = $1 AND question_idx = $2")
        .bind(s.source_id)
        .bind(pos[0])
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!(g, "correct");
}

/// "The request-level 400s, each leaving nothing written and no operation recorded".
#[sqlx::test]
async fn request_level_400s(pool: sqlx::PgPool) {
    let app = TestApp::with(pool, &[("SYNC_MAX_OPS", "3")]).await;
    let mut d = device(&app, "alice").await;
    let ops: Vec<Value> = (0..4).map(|_| d.op("trash_cascade", json!({ "cascade_id": Uuid::new_v4() }))).collect();
    let base = json!({ "device_id": d.id, "app_version": 1, "cursor": d.cursor, "question_rows_for": [] });
    let mut cases = vec![];
    let mut b = base.clone();
    b["ops"] = json!(ops);
    cases.push(("SYNC_MAX_OPS + 1", b));
    let mut b = base.clone();
    b["ops"] = json!([ops[0]]);
    // A token the server would take on its own, so the operation is what is refused.
    let token = acrodont::sync::pull::PageToken {
        u: d.client.user_id.unwrap(),
        cur: None,
        ceil: 0,
        qrf: vec![],
        table: 0,
        after: vec![],
    }
    .encode();
    b["page_token"] = json!(token);
    let mut alone = base.clone();
    alone["page_token"] = json!(token);
    assert_eq!(d.raw_sync(alone).await.status, StatusCode::OK, "the token without an operation");
    cases.push(("page_token with an operation", b));
    let mut b = base.clone();
    b["question_rows_for"] = json!((0..=acrodont::config::MAX_QUESTION_ROWS_FOR).map(|_| Uuid::new_v4()).collect::<Vec<_>>());
    cases.push(("question_rows_for past MAX_QUESTION_ROWS_FOR", b));
    let mut b = base.clone();
    let mut o = ops[0].clone();
    o["device_id"] = json!(d.id);
    b["ops"] = json!([o]);
    cases.push(("operation-level device_id", b));
    let mut b = base.clone();
    b["app_version"] = json!("1.2.3");
    cases.push(("non-numeric app_version", b));
    let mut b = base.clone();
    let mut o = d.op("set_cascade_options", json!({ "cascade_id": Uuid::new_v4(), "segment_size": 5, "colour": "red" }));
    o["x"] = json!(1);
    b["ops"] = json!([o]);
    cases.push(("an options op with another field", b));
    // A cascade's settings are their own operation, never an options one.
    let mut b = base.clone();
    b["ops"] = json!([d.op("set_cascade_options", json!({ "cascade_id": Uuid::new_v4(), "settings": { "show_hooks": false } }))]);
    cases.push(("an options op carrying settings", b));
    let mut b = base.clone();
    b["ops"] = json!([d.op("set_cascade_settings", json!({ "cascade_id": Uuid::new_v4(), "settings": {}, "segment_size": 5 }))]);
    cases.push(("a settings op with another field", b));
    let mut b = base.clone();
    b["presets_version"] = json!("one");
    cases.push(("a presets_version that is no number", b));
    // A NUL is text Postgres cannot hold, in a shared setting's value at any depth.
    for value in [json!("a\u{0}b"), json!({ "inner": ["\u{0}"] }), json!({ "k\u{0}": 1 })] {
        let mut b = base.clone();
        b["settings"] = json!({ "border_px": { "value": value, "at": "2026-11-11T10:00:00Z" } });
        cases.push(("a NUL in a shared setting", b));
    }
    for (what, body) in cases {
        let r = d.raw_sync(body).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{what}");
    }
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_operations").fetch_one(app.db()).await.unwrap();
    assert_eq!(n, 0, "nothing recorded");
    // device_seq 0, and a device_seq reused under another id: invalid, not error, not recorded.
    let mut zero = d.op("trash_cascade", json!({ "cascade_id": Uuid::new_v4() }));
    zero["device_seq"] = json!(0);
    let r = d.sync(vec![zero]).await;
    assert_eq!(result(&r, 0)["reason"], "invalid");
    let first = d.op("trash_cascade", json!({ "cascade_id": Uuid::new_v4() }));
    let mut reuse = d.op("trash_cascade", json!({ "cascade_id": Uuid::new_v4() }));
    reuse["device_seq"] = first["device_seq"].clone();
    d.sync(vec![first]).await;
    let r = d.sync(vec![reuse]).await;
    assert_eq!(result(&r, 0)["reason"], "invalid");
    let errors: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_operations WHERE reason = 'error'").fetch_one(app.db()).await.unwrap();
    assert_eq!(errors, 0);
}

/// "An operation id already recorded for another user is rejected as not found."
#[sqlx::test]
async fn an_id_recorded_for_another_user_is_not_found(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let mut b = device(&app, "bob").await;
    let s = cascade(&app, &mut a, Setup::new(3)).await;
    let op = a.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    assert_eq!(result(&a.sync(vec![op.clone()]).await, 0)["status"], "applied");
    let mut stolen = b.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    stolen["id"] = op["id"].clone();
    assert_eq!(result(&b.sync(vec![stolen]).await, 0)["reason"], "not_found");
}

/// The device mark: records of result-free operations below it go; a stale
/// resend below it with no record is answered applied and not applied again.
#[sqlx::test]
async fn the_acknowledged_mark(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(3)).await;
    let q = quiz_now(&app, s.source_id).await;
    let pos = positions(&app, s.source_id).await;
    let old = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[0], "grade": "missed" }));
    d.sync(vec![old.clone()]).await;
    let newer = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[0], "grade": "correct" }));
    d.sync(vec![newer]).await;
    let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_operations").fetch_one(app.db()).await.unwrap();
    assert_eq!(kept, 1, "the first grade's record went once the second batch proved it acknowledged");
    // A stale resend of the older grade: applied, and not applied again.
    let r = d.sync(vec![old]).await;
    assert_eq!(result(&r, 0)["status"], "applied");
    let g: String = sqlx::query_scalar("SELECT grade::text FROM quiz_questions WHERE quiz_id = $1 AND question_idx = $2")
        .bind(s.source_id)
        .bind(pos[0])
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!(g, "correct", "the newer grade stands");
    // Result-bearing records stay.
    let mut ops = grades(&app, &mut d, s.source_id, 1, "CC").await;
    let (fin, _) = finish_op(&app, &mut d, s.source_id, "5").await;
    ops.push(fin);
    d.sync(ops).await;
    let x = d.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    d.sync(vec![x]).await;
    let types: Vec<String> = sqlx::query_scalar("SELECT op_type::text FROM sync_operations ORDER BY device_seq")
        .fetch_all(app.db())
        .await
        .unwrap();
    assert_eq!(types, ["finish", "trash_cascade"]);
}

/// "A sync whose app_version is below MIN_APP_VERSION gets 426 with its
/// operations applied and their results, while the build number equal to it
/// syncs normally; an operation whose seen_seq is above sync_seq is invalid;
/// trash on a trashed cascade, restore or purge of an active cascade and a
/// purge_quiz on a purged quiz are trashed, not_trashed, not_trashed and not_found."
#[sqlx::test]
async fn app_versions_and_simple_rejections(pool: sqlx::PgPool) {
    let app = TestApp::with(pool, &[("MIN_APP_VERSION", "7"), ("SYNC_RATE_PER_MINUTE", "100000")]).await;
    let mut d = device(&app, "alice").await;
    d.app_version = 6;
    let s = cascade(&app, &mut d, Setup::new(3)).await;
    let op = d.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    let r = d.sync(vec![op]).await;
    assert_eq!(r.status, StatusCode::UPGRADE_REQUIRED);
    assert_eq!(result(&r, 0)["status"], "applied");
    let trashed: bool = sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM cascades").fetch_one(app.db()).await.unwrap();
    assert!(trashed);
    d.app_version = 7;
    assert_eq!(d.sync(vec![]).await.status, StatusCode::OK);
    let mut ahead = d.op("restore_cascade", json!({ "cascade_id": s.cascade_id }));
    ahead["seen_seq"] = json!(d.cursor.unwrap() + 10);
    assert_eq!(result(&d.sync(vec![ahead]).await, 0)["reason"], "invalid");
    let t = d.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    assert_eq!(result(&d.sync(vec![t]).await, 0)["reason"], "trashed");
    let r = d.op("restore_cascade", json!({ "cascade_id": s.cascade_id }));
    d.sync(vec![r]).await;
    let r = d.op("restore_cascade", json!({ "cascade_id": s.cascade_id }));
    assert_eq!(result(&d.sync(vec![r]).await, 0)["reason"], "not_trashed");
    let p = d.op("purge_cascade", json!({ "cascade_id": s.cascade_id }));
    assert_eq!(result(&d.sync(vec![p]).await, 0)["reason"], "not_trashed");
    let p = d.op("purge_quiz", json!({ "quiz_id": Uuid::new_v4() }));
    assert_eq!(result(&d.sync(vec![p]).await, 0)["reason"], "not_found");
}

/// Invalid option and setting values are `invalid` before any
/// write: the row unchanged and nothing recorded as `error`.
#[sqlx::test]
async fn out_of_range_values_are_invalid_never_error(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(10)).await;
    let ops = vec![
        d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 3 })),
        d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 300001 })),
        d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 1 })),
        d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "progression": "spiral" })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "leave_value_decimals": 4 } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "leave_value_decimals": -1 } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "leave_value_decimals": "2" } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "leave_value_decimals": 1.5 } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "show_definitions": "no" } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "show_hooks": 0 } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "reveal_correct": "missed" } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "answer_mode": "spoken" } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "Bad-Name": 1 } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "question_font": "a\u{0}b" } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "bindings": "x".repeat(17 * 1024) } })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": "show_hooks" })),
        d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": {} })),
    ];
    let r = d.sync(ops).await;
    for x in r.json()["results"].as_array().unwrap() {
        assert_eq!(x["reason"], "invalid", "{x}");
    }
    let (seg, settings): (i32, String) = sqlx::query_as("SELECT segment_size, settings::text FROM cascades")
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!((seg, settings.as_str()), (0, "{}"));
    let errors: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_operations WHERE reason = 'error'").fetch_one(app.db()).await.unwrap();
    assert_eq!(errors, 0);
    // The schema refuses such a row directly.
    let r = sqlx::query("UPDATE quizzes SET segment_size = 4 WHERE id = $1").bind(s.source_id).execute(app.db()).await;
    assert!(r.is_err());
}

/// An operation type the server does not know is `invalid`, not recorded, and
/// does not stop the batch. Controls are the device's own, so `set_bindings`
/// is one of these, and no setting is the account's, so `set_preferences` is too.
#[sqlx::test]
async fn an_unknown_operation_type_is_invalid(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(3)).await;
    let ops = vec![
        d.op("set_bindings", json!({ "bindings": [{ "action": "show_next", "kind": "key", "code": "Space" }] })),
        d.op("teleport", json!({})),
        d.op("set_preferences", json!({ "reveal_correct": false })),
        d.op("trash_cascade", json!({ "cascade_id": s.cascade_id })),
    ];
    let r = d.sync(ops).await;
    assert_eq!(result(&r, 0)["reason"], "invalid");
    assert_eq!(result(&r, 1)["reason"], "invalid");
    assert_eq!(result(&r, 2)["reason"], "invalid");
    assert_eq!(result(&r, 3)["status"], "applied");
    let types: Vec<String> = sqlx::query_scalar("SELECT op_type::text FROM sync_operations").fetch_all(app.db()).await.unwrap();
    assert!(types.iter().all(|t| t == "trash_cascade"), "{types:?}");
}

/// A quiz has no options of its own: `set_quiz_options` is no operation, so
/// it is rejected as invalid like any unknown type, for a chain quiz and the
/// Source quiz alike, and is never recorded.
#[sqlx::test]
async fn no_quiz_has_options_of_its_own(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let mut setup = Setup::new(10);
    setup.segment_size = 5;
    let s = cascade(&app, &mut d, setup).await;
    let mut ops = grades(&app, &mut d, s.source_id, 0, "CCCCM").await;
    let q = quiz_now(&app, s.source_id).await;
    let chain = Uuid::new_v4();
    ops.push(d.op("finish_segment", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "segment_end": 5,
                                              "shuffle_seed": "77", "new_quiz_id": chain })));
    ops.push(d.op("set_quiz_options", json!({ "quiz_id": chain, "progression": "ladder" })));
    ops.push(d.op("set_quiz_options", json!({ "quiz_id": chain, "segment_size": 5 })));
    ops.push(d.op("set_quiz_options", json!({ "quiz_id": s.source_id, "progression": "drill" })));
    let r = d.sync(ops).await;
    let reasons: Vec<Value> = r.json()["results"].as_array().unwrap()[6..].iter().map(|x| x["reason"].clone()).collect();
    assert_eq!(reasons, [json!("invalid"), json!("invalid"), json!("invalid")]);
    let recorded: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_operations WHERE op_type::text NOT IN ('grade', 'finish_segment')")
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!(recorded, 0);
}

/// finish_segment refusals, and the race for one boundary.
#[sqlx::test]
async fn finish_segment_rules_and_races(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let mut setup = Setup::new(20);
    setup.segment_size = 5;
    let s = cascade(&app, &mut a, setup).await;
    let mut b = a.sibling(&app);
    b.qrf = a.qrf.clone();
    b.sync(vec![]).await;
    let q = quiz_now(&app, s.source_id).await;
    let fs = |d: &mut Device<'_>, end: i64, new: Uuid| {
        d.op("finish_segment", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "segment_end": end,
                                        "shuffle_seed": "99", "new_quiz_id": new }))
    };
    // Ungraded before the end, not a multiple, past the count; at the count is the last run's end.
    let ops = [5, 7, 25, 20].map(|end| fs(&mut a, end, Uuid::new_v4())).to_vec();
    let r = a.sync(ops).await;
    let reasons: Vec<Value> = r.json()["results"].as_array().unwrap().iter().map(|x| x["reason"].clone()).collect();
    assert_eq!(reasons, [json!("ungraded"), json!("bad_segment"), json!("bad_segment"), json!("ungraded")]);
    // Both devices grade the run with a miss and race on the boundary.
    let ga = grades(&app, &mut a, s.source_id, 0, "CCCCM").await;
    a.sync(ga).await;
    let o = fs(&mut a, 5, Uuid::new_v4());
    let ra = a.sync(vec![o.clone()]).await;
    assert_eq!(result(&ra, 0)["outcome"], "drilled");
    // A repeated finish_segment is applied once, with the same result.
    assert_eq!(result(&a.sync(vec![o]).await, 0), result(&ra, 0));
    let o = fs(&mut b, 5, Uuid::new_v4());
    let rb = b.sync(vec![o]).await;
    assert_eq!(result(&rb, 0)["reason"], "duplicate_segment");
    let drills: i64 = sqlx::query_scalar("SELECT count(*) FROM quizzes WHERE origin = 'segment'").fetch_one(app.db()).await.unwrap();
    assert_eq!(drills, 1);
    // A run that missed nothing: the loser meets the cursor test, not a duplicate.
    let chain: Uuid = sqlx::query_scalar("SELECT id FROM quizzes WHERE origin = 'segment'").fetch_one(app.db()).await.unwrap();
    let ops = grades(&app, &mut a, chain, 0, "C").await;
    a.sync(ops).await;
    let (f, _) = finish_op(&app, &mut a, chain, "3").await;
    a.sync(vec![f]).await;
    let g = grades(&app, &mut a, s.source_id, 5, "CCCCC").await;
    a.sync(g).await;
    let o = fs(&mut a, 10, Uuid::new_v4());
    let win = a.sync(vec![o]).await;
    assert_eq!(result(&win, 0)["outcome"], "continued");
    let o = fs(&mut b, 10, Uuid::new_v4());
    let lose = b.sync(vec![o]).await;
    assert_eq!(result(&lose, 0)["reason"], "bad_segment");
}

/// A grade on a question of a run another device has passed is applied; that
/// device's cursor move inside the passed run is bad_cursor and its
/// finish_segment for the boundary duplicate_segment.
#[sqlx::test]
async fn grading_a_passed_run(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let mut setup = Setup::new(10);
    setup.segment_size = 5;
    let s = cascade(&app, &mut a, setup).await;
    let mut b = a.sibling(&app);
    b.sync(vec![]).await;
    let q = quiz_now(&app, s.source_id).await;
    let mut ops = grades(&app, &mut a, s.source_id, 0, "CCCCM").await;
    ops.push(a.op("finish_segment", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "segment_end": 5,
                                             "shuffle_seed": "8", "new_quiz_id": Uuid::new_v4() })));
    a.sync(ops).await;
    let before: (i32, i32) = sqlx::query_as("SELECT correct_count, missed_count FROM quizzes WHERE id = $1")
        .bind(s.source_id)
        .fetch_one(app.db())
        .await
        .unwrap();
    let pos = positions(&app, s.source_id).await;
    let g = b.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[4], "grade": "correct" }));
    let m = b.op("move_cursor", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "position": 3 }));
    let f = b.op("finish_segment", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "segment_end": 5,
                                           "shuffle_seed": "9", "new_quiz_id": Uuid::new_v4() }));
    let r = b.sync(vec![g, m, f]).await;
    let got: Vec<(Value, Value)> = r.json()["results"].as_array().unwrap().iter().map(|x| (x["status"].clone(), x["reason"].clone())).collect();
    assert_eq!(got, [(json!("applied"), Value::Null), (json!("rejected"), json!("bad_cursor")), (json!("rejected"), json!("duplicate_segment"))]);
    let after: (i32, i32) = sqlx::query_as("SELECT correct_count, missed_count FROM quizzes WHERE id = $1")
        .bind(s.source_id)
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!(after, (before.0 + 1, before.1 - 1), "the attempt's counters move");
    let drills: i64 = sqlx::query_scalar("SELECT count(*) FROM quizzes WHERE origin = 'segment'").fetch_one(app.db()).await.unwrap();
    assert_eq!(drills, 1);
}

/// move_cursor bounds, and a device_seq gap left by a coalesced cursor move.
#[sqlx::test]
async fn cursor_bounds_and_gaps(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let mut setup = Setup::new(10);
    setup.segment_size = 5;
    let s = cascade(&app, &mut d, setup).await;
    let q = quiz_now(&app, s.source_id).await;
    let mv = |d: &mut Device<'_>, p: i64| d.op("move_cursor", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "position": p }));
    let first = mv(&mut d, 1);
    d.next_seq += 3; // a gap
    let at_boundary = mv(&mut d, 5);
    let r = d.sync(vec![first, at_boundary]).await;
    assert_eq!(result(&r, 0)["status"], "applied");
    assert_eq!(result(&r, 1)["reason"], "bad_cursor");
    // With no segments, at the question count.
    let o = d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 0 }));
    d.sync(vec![o]).await;
    let ops = vec![mv(&mut d, 10), mv(&mut d, 9)];
    let r = d.sync(ops).await;
    assert_eq!(result(&r, 0)["reason"], "bad_cursor");
    assert_eq!(result(&r, 1)["status"], "applied");
    // A grade for a question not in the quiz is not found.
    let g = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": 99, "grade": "correct" }));
    assert_eq!(result(&d.sync(vec![g]).await, 0)["reason"], "not_found");
}

/// "`finish` is rejected while a question is ungraded, and applied with an
/// outcome that differs from the sender's when another device's grade moved
/// the score across the threshold"; a second finish after one that cleared
/// the quiz is not_active and after one that reset it stale_attempt.
#[sqlx::test]
async fn finishes_across_devices(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let s = cascade(&app, &mut a, Setup::new(5)).await;
    let mut b = a.sibling(&app);
    b.sync(vec![]).await;
    let (f, _) = finish_op(&app, &mut a, s.source_id, "11").await;
    assert_eq!(result(&a.sync(vec![f]).await, 0)["reason"], "ungraded");
    // Level 1 descends with two misses.
    let mut ops = grades(&app, &mut a, s.source_id, 0, "CCCMM").await;
    let (f, l2) = finish_op(&app, &mut a, s.source_id, "12").await;
    ops.push(f);
    a.sync(ops).await;
    b.sync(vec![]).await;
    // Device A grades Level 2 all correct (it would clear); device B, which
    // had seen A's grades, regrades one missed.
    let ga = grades(&app, &mut a, l2, 0, "CC").await;
    a.sync(ga).await;
    b.sync(vec![]).await;
    let q2 = quiz_now(&app, l2).await;
    let pos = positions(&app, l2).await;
    let gb = b.op("grade", json!({ "quiz_id": l2, "attempt": q2.attempt, "attempt_seed": q2.seed, "question_idx": pos[0], "grade": "missed" }));
    b.sync(vec![gb]).await;
    // A's finish expected "cleared"; the server's grades make it a descent.
    let (fa, _) = finish_op(&app, &mut a, l2, "13").await;
    let r = a.sync(vec![fa.clone()]).await;
    assert_eq!(result(&r, 0)["outcome"], "descended");
    // A second finish on the reset quiz, naming the old attempt: stale_attempt.
    let mut o = fa.clone();
    o["id"] = json!(Uuid::new_v4());
    o["device_seq"] = json!(b.next_seq);
    b.next_seq += 1;
    o["new_quiz_id"] = json!(Uuid::new_v4());
    let r = b.sync(vec![o]).await;
    assert_eq!(result(&r, 0)["reason"], "stale_attempt");
}

/// Options operations resolve whole, a cascade's settings with its options:
/// timestamps and seen_seq, clamping, and a device's own changes never
/// competing on timestamps.
#[sqlx::test]
async fn latest_wins_whole(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let s = cascade(&app, &mut a, Setup::new(10)).await;
    let mut b = a.sibling(&app);
    b.sync(vec![]).await;
    let t0 = Utc::now();
    // Interleaved: A changes the segment size at t0+1s, B the progression at t0+2s,
    // but A's arrives second with the earlier time.
    let ob = b.op_at("set_cascade_options", json!({ "cascade_id": s.cascade_id, "progression": "drill" }), t0 + Duration::seconds(2));
    let oa = a.op_at("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 5 }), t0 + Duration::seconds(1));
    assert_eq!(result(&b.sync(vec![ob]).await, 0)["status"], "applied");
    // A had not seen B's change (its cursor is older): the earlier time loses whole.
    assert_eq!(result(&a.sync(vec![oa]).await, 0)["reason"], "stale");
    let (seg, prog): (i32, String) = sqlx::query_as("SELECT segment_size, progression::text FROM cascades").fetch_one(app.db()).await.unwrap();
    assert_eq!((seg, prog.as_str()), (0, "drill"));
    // Having seen it (seen_seq), an older timestamp still applies.
    let oa = a.op_at("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 5 }), t0);
    assert_eq!(result(&a.sync(vec![oa]).await, 0)["status"], "applied");
    // The cascade's settings are not options: merged per setting, the later
    // `at` winning, so A's change to another setting is kept beside B's, and
    // A's older change to B's setting is applied but loses to it.
    let pb = b.op_at("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "show_hooks": false } }), t0 + Duration::seconds(5));
    assert_eq!(result(&b.sync(vec![pb]).await, 0)["status"], "applied");
    let mut other = a.op_at(
        "set_cascade_settings",
        json!({ "cascade_id": s.cascade_id, "settings": { "leave_value_decimals": 2, "show_hooks": true } }),
        t0 + Duration::seconds(4),
    );
    other["seen_seq"] = json!(0);
    assert_eq!(result(&a.sync(vec![other]).await, 0)["status"], "applied");
    let settings: String = sqlx::query_scalar("SELECT settings::text FROM cascades").fetch_one(app.db()).await.unwrap();
    let settings: Value = serde_json::from_str(&settings).unwrap();
    assert_eq!(settings["show_hooks"]["value"], json!(false), "the later change of a setting wins");
    assert_eq!(settings["leave_value_decimals"]["value"], json!(2), "another setting's change is kept");
    // Two changes from one device with a clock a day ahead, in one batch: both applied.
    let mut fast = b.sibling(&app);
    fast.skew = Duration::days(1);
    let o1 = fast.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 5 }));
    let o2 = fast.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 6 }));
    let p1 = fast.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "reveal_correct": false } }));
    let p2 = fast.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "leave_value_decimals": 3 } }));
    let r = fast.sync(vec![o1, o2, p1, p2]).await;
    for i in 0..4 {
        assert_eq!(result(&r, i)["status"], "applied", "{i}");
    }
    let clamped: bool = sqlx::query_scalar("SELECT options_changed_at <= now() + interval '5 minutes' FROM cascades WHERE id = $1")
        .bind(s.cascade_id)
        .fetch_one(app.db())
        .await
        .unwrap();
    assert!(clamped, "stored at least(at, now() + 5 minutes)");
}

/// Grades between devices: the first grade applies; a device's own regrade
/// with an earlier graded_at applies; another device's earlier grade is
/// stale unless its seen_seq covers the current grade; a grade a year ahead
/// is stored at now() + 5 minutes and loses to a real grade ten minutes
/// later; a grade's `at` is stored as graded_at, to the second.
#[sqlx::test]
async fn grade_conflicts(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let s = cascade(&app, &mut a, Setup::new(4)).await;
    let mut b = a.sibling(&app);
    b.sync(vec![]).await;
    let q = quiz_now(&app, s.source_id).await;
    let pos = positions(&app, s.source_id).await;
    let now = Utc::now();
    let g = |d: &mut Device<'_>, i: usize, grade: &str, at| {
        d.op_at("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[i], "grade": grade }), at)
    };
    let o = g(&mut a, 0, "correct", now);
    assert_eq!(result(&a.sync(vec![o]).await, 0)["status"], "applied");
    let stored: chrono::DateTime<Utc> = sqlx::query_scalar("SELECT graded_at FROM quiz_questions WHERE quiz_id = $1 AND question_idx = $2")
        .bind(s.source_id)
        .bind(pos[0])
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!(stored, acrodont::cards::to_second(now), "at is stored as graded_at, cut to the second");
    // Own regrade, earlier time: applies.
    let o = g(&mut a, 0, "missed", now - Duration::minutes(1));
    assert_eq!(result(&a.sync(vec![o]).await, 0)["status"], "applied");
    // B had not seen it, and is earlier: stale.
    let mut early = g(&mut b, 0, "correct", now - Duration::minutes(2));
    early["seen_seq"] = json!(0);
    assert_eq!(result(&b.sync(vec![early]).await, 0)["reason"], "stale");
    // B, having pulled (seen_seq covers it), earlier time: applies.
    b.sync(vec![]).await;
    let o = g(&mut b, 0, "correct", now - Duration::minutes(3));
    assert_eq!(result(&b.sync(vec![o]).await, 0)["status"], "applied");
    // A year ahead from A (not having seen): stored at now + 5 min, loses to a real grade 10 min later.
    let mut ahead = g(&mut a, 1, "missed", now + Duration::days(365));
    ahead["seen_seq"] = json!(0);
    a.sync(vec![ahead]).await;
    let mut later = g(&mut b, 1, "correct", now + Duration::minutes(10));
    later["seen_seq"] = json!(0);
    assert_eq!(result(&b.sync(vec![later]).await, 0)["status"], "applied");
}

/// Account binding on sync: Bob's cookie naming Alice, or no header: 401 with
/// nothing applied, recorded or pulled.
#[sqlx::test]
async fn sync_needs_the_account_binding(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let alice = app.signed_in("alice").await;
    let mut d = device(&app, "bob").await;
    let s = cascade(&app, &mut d, Setup::new(3)).await;
    let op = d.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    let bob = d.client.user_id;
    d.client.user_id = alice.user_id;
    assert_eq!(d.sync(vec![op.clone()]).await.status, StatusCode::UNAUTHORIZED);
    d.client.send_user_header = false;
    assert_eq!(d.sync(vec![op.clone()]).await.status, StatusCode::UNAUTHORIZED);
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_operations").fetch_one(app.db()).await.unwrap();
    assert_eq!(n, 0);
    d.client.send_user_header = true;
    d.client.user_id = bob;
    assert_eq!(result(&d.sync(vec![op]).await, 0)["status"], "applied");
}

/// One user cannot reach another's cascades through sync or REST.
#[sqlx::test]
async fn another_users_rows_are_out_of_reach(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut a = device(&app, "alice").await;
    let s = cascade(&app, &mut a, Setup::new(3)).await;
    let mut b = device(&app, "bob").await;
    b.qrf = vec![s.cascade_id];
    let q = quiz_now(&app, s.source_id).await;
    let ops = vec![
        b.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": 0, "grade": "correct" })),
        b.op("trash_cascade", json!({ "cascade_id": s.cascade_id })),
        b.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "segment_size": 5 })),
    ];
    let (res, pages) = b.sync_all(ops).await;
    assert!(res.iter().all(|r| r["reason"] == "not_found"));
    assert!(rows(&pages, "cascades").is_empty() && rows(&pages, "quizzes").is_empty());
    for path in [
        format!("/api/cascades/{}/cards?from=0&limit=5", s.cascade_id),
        format!("/api/cascades/{}/quizzes/{}/grades?from=0&limit=5", s.cascade_id, s.source_id),
    ] {
        assert_eq!(b.client.get(&path).await.status, StatusCode::NOT_FOUND, "{path}");
    }
}

/// "The first grade on an ungraded question and the first move_cursor on a fresh quiz are applied."
#[sqlx::test]
async fn first_grades_and_moves(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(3)).await;
    let q = quiz_now(&app, s.source_id).await;
    let pos = positions(&app, s.source_id).await;
    let mut g = d.op("grade", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "question_idx": pos[0], "grade": "correct" }));
    g["seen_seq"] = json!(0);
    let mut m = d.op("move_cursor", json!({ "quiz_id": s.source_id, "attempt": 1, "attempt_seed": q.seed, "position": 1 }));
    m["seen_seq"] = json!(0);
    let r = d.sync(vec![g, m]).await;
    assert_eq!(result(&r, 0)["status"], "applied");
    assert_eq!(result(&r, 1)["status"], "applied");
    // A device-created quiz id that already exists is rejected.
    let mut ops = grades(&app, &mut d, s.source_id, 1, "CM").await;
    let (mut f, _) = finish_op(&app, &mut d, s.source_id, "4").await;
    f["new_quiz_id"] = json!(s.source_id);
    ops.push(f);
    let r = d.sync(ops).await;
    assert_eq!(result(&r, 2)["reason"], "invalid");
}

/// "an options change seconds after creation from a device whose clock is
/// behind the server is applied, not stale."
#[sqlx::test]
async fn an_options_change_right_after_creation_from_a_slow_clock(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let c = app.seed_fixture_catalog("root").await;
    let mut d = Device::new(c);
    d.skew = -Duration::minutes(10);
    let id = Uuid::new_v4();
    let at = d.now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let r = d
        .client
        .post("/api/cascades", json!({
            "id": id, "source_quiz_id": Uuid::new_v4(), "device_id": d.id, "at": at, "name": format!("A cascade {}", Uuid::new_v4().simple()),
            "lexicon": "EN-FIX", "quiz_type": "anagram", "clear_threshold": 80, "segment_size": 0,
            "progression": "ladder",
            "filters": { "op": "and", "children": [{ "type": "length", "negated": false, "min": 7, "max": 7 }] },
        }))
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
    d.skew = -Duration::minutes(10) + Duration::seconds(3);
    let o = d.op("set_cascade_options", json!({ "cascade_id": id, "segment_size": 5 }));
    // The device has not pulled since creating it.
    let mut o = o;
    o["seen_seq"] = json!(0);
    assert_eq!(common::sync::one(&mut d, o).await, "applied");
}

/// "`set_cascade_options` may carry the clear threshold": 1–100, the cascade's
/// alone, and read by every finish, so the pass in progress is judged by the
/// new value.
#[sqlx::test]
async fn the_clear_threshold_changes_for_the_pass_in_progress(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(5)).await;
    // Level 1 descends with two misses (60% < 80%).
    let mut ops = grades(&app, &mut d, s.source_id, 0, "CCCMM").await;
    let (f, l2) = finish_op(&app, &mut d, s.source_id, "21").await;
    ops.push(f);
    let r = d.sync(ops).await;
    assert_eq!(result(&r, 5)["outcome"], "descended");
    // Out of range or not a whole number: invalid, and nothing changes.
    let bad: Vec<Value> = [json!(0), json!(101), json!(-1), json!(50.5), json!("50"), json!(true)]
        .into_iter()
        .map(|t| d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "clear_threshold": t })))
        .collect();
    let r = d.sync(bad).await;
    for x in r.json()["results"].as_array().unwrap() {
        assert_eq!(x["reason"], "invalid", "{x}");
    }
    // Alphabetical order is an answer setting, not an option: set_cascade_options never carries it.
    let o = d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "require_alphabetical": true }));
    let body = json!({ "device_id": d.id, "app_version": 1, "cursor": d.cursor, "question_rows_for": [], "ops": [o] });
    assert_eq!(d.raw_sync(body).await.status, StatusCode::BAD_REQUEST);
    // Level 2 half right, then the threshold lowered to 50 mid-pass: the finish clears it.
    let mut ops = grades(&app, &mut d, l2, 0, "CM").await;
    ops.push(d.op("set_cascade_options", json!({ "cascade_id": s.cascade_id, "clear_threshold": 50 })));
    let (f, _) = finish_op(&app, &mut d, l2, "22").await;
    ops.push(f);
    let r = d.sync(ops).await;
    assert_eq!(result(&r, 2)["status"], "applied");
    assert_eq!(result(&r, 3)["outcome"], "cleared");
    let (thr, seg): (i16, i32) = sqlx::query_as("SELECT clear_threshold, segment_size FROM cascades WHERE id = $1")
        .bind(s.cascade_id)
        .fetch_one(app.db())
        .await
        .unwrap();
    assert_eq!((thr, seg), (50, 0), "the threshold alone changed");
}

/// A cascade's settings (PLAN.md § Settings → Where a setting applies): a
/// cascade made with no preset has none; `set_cascade_settings` changes any
/// subset at a time, each stamped with the operation's `at`, null meaning the
/// default; they pull back on the cascade's row.
#[sqlx::test]
async fn a_cascades_settings_set_and_pull_back(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(5)).await;
    let mut other = d.sibling(&app);
    let (_, pages) = other.sync_all(vec![]).await;
    assert_eq!(rows(&pages, "cascades")[0]["settings"], json!({}));
    let t0 = Utc::now();
    let o = d.op_at(
        "set_cascade_settings",
        json!({ "cascade_id": s.cascade_id, "settings": { "show_definitions": false, "show_hooks": false,
                "leave_value_decimals": 3, "question_size_px": 48, "bindings": [{ "action": "previous" }] } }),
        t0,
    );
    assert_eq!(result(&d.sync(vec![o]).await, 0)["status"], "applied");
    // One setting alone leaves the others as they are; null is the default, a change like any other.
    let o = d.op_at(
        "set_cascade_settings",
        json!({ "cascade_id": s.cascade_id, "settings": { "show_hooks": true, "show_definitions": null } }),
        t0 + Duration::seconds(1),
    );
    assert_eq!(result(&d.sync(vec![o]).await, 0)["status"], "applied");
    let (_, pages) = other.sync_all(vec![]).await;
    let got = &rows(&pages, "cascades")[0]["settings"];
    let values: Value = got.as_object().unwrap().iter().map(|(k, e)| (k.clone(), e["value"].clone())).collect();
    assert_eq!(
        values,
        json!({ "show_hooks": true, "show_definitions": null, "leave_value_decimals": 3, "question_size_px": 48,
                "bindings": [{ "action": "previous" }] })
    );
    let at = |k: &str| got[k]["at"].as_str().unwrap().parse::<chrono::DateTime<Utc>>().unwrap();
    assert!(at("show_hooks") > at("question_size_px"), "each change keeps its own time");
    // Out of range or the wrong type: invalid, and nothing changes.
    let bad: Vec<Value> = [json!({ "leave_value_decimals": 4 }), json!({ "leave_value_decimals": "1" }), json!({ "show_hooks": "true" })]
        .into_iter()
        .map(|f| d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": f })))
        .collect();
    let r = d.sync(bad).await;
    for x in r.json()["results"].as_array().unwrap() {
        assert_eq!(x["reason"], "invalid", "{x}");
    }
    let decimals: Value = sqlx::query_scalar::<_, String>("SELECT settings::text FROM cascades")
        .fetch_one(app.db())
        .await
        .map(|t| serde_json::from_str::<Value>(&t).unwrap()["leave_value_decimals"]["value"].clone())
        .unwrap();
    assert_eq!(decimals, json!(3));
    // A cascade in the Trash takes no settings change.
    let t = d.op("trash_cascade", json!({ "cascade_id": s.cascade_id }));
    assert_eq!(result(&d.sync(vec![t]).await, 0)["status"], "applied");
    let o = d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "show_hooks": false } }));
    assert_eq!(result(&d.sync(vec![o]).await, 0)["reason"], "trashed");
}

/// Changes for all cascades on all devices (PLAN.md § Settings → Where a
/// setting applies): a sync carries the ones made on the device, every
/// response carries the account's, and per setting the later `at` wins,
/// whichever device sent it and in whatever order.
#[sqlx::test]
async fn account_settings_merge_and_come_back(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let mut other = d.sibling(&app);
    let body = |dev: &Device, shared: Value| {
        json!({ "device_id": dev.id, "app_version": 1, "cursor": dev.cursor, "question_rows_for": [], "ops": [],
                "settings": shared })
    };
    // Nothing shared yet: an empty object.
    assert_eq!(d.sync(vec![]).await.json()["settings"], json!({}));
    let r = d
        .raw_sync(body(&d, json!({ "answer_size_px": { "value": 48, "at": "2026-11-11T10:00:00.000Z" },
                                   "bindings": { "value": [{ "action": "show_next" }], "at": "2026-11-11T10:00:00Z" } })))
        .await;
    assert_eq!(r.status, StatusCode::OK);
    // The other device sees both; `at` comes back in one form.
    let shared = other.sync(vec![]).await.json()["settings"].clone();
    assert_eq!(shared["answer_size_px"], json!({ "value": 48, "at": "2026-11-11T10:00:00.000Z" }));
    assert_eq!(shared["bindings"]["at"], json!("2026-11-11T10:00:00.000Z"));
    // An older share of the same setting loses; a newer one wins; others are kept.
    other.raw_sync(body(&other, json!({ "answer_size_px": { "value": 20, "at": "2026-11-11T09:00:00.000Z" } }))).await;
    assert_eq!(d.sync(vec![]).await.json()["settings"]["answer_size_px"]["value"], json!(48));
    other.raw_sync(body(&other, json!({ "answer_size_px": { "value": 30, "at": "2026-11-11T11:00:00.000Z" } }))).await;
    let shared = d.sync(vec![]).await.json()["settings"].clone();
    assert_eq!((&shared["answer_size_px"]["value"], &shared["bindings"]["value"][0]["action"]), (&json!(30), &json!("show_next")));
    // A share stamped by a clock far ahead is kept as five minutes from now at
    // most, so the next real share of that setting wins it back.
    d.raw_sync(body(&d, json!({ "border_px": { "value": 9, "at": "2099-01-01T00:00:00.000Z" } }))).await;
    let kept = other.sync(vec![]).await.json()["settings"]["border_px"].clone();
    let at: chrono::DateTime<Utc> = kept["at"].as_str().unwrap().parse().unwrap();
    assert_eq!(kept["value"], json!(9));
    assert!(at <= Utc::now() + Duration::minutes(5), "clamped: {at}");
    let soon = (Utc::now() + Duration::minutes(6)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    other.raw_sync(body(&other, json!({ "border_px": { "value": 2, "at": soon } }))).await;
    assert_eq!(d.sync(vec![]).await.json()["settings"]["border_px"]["value"], json!(2));
    // A malformed share is a 400, and changes nothing.
    for bad in [
        json!([]),
        json!({ "Answer": { "value": 1, "at": "2026-11-11T12:00:00Z" } }),
        json!({ "answer_size_px": { "value": 1 } }),
        json!({ "answer_size_px": { "value": 1, "at": "yesterday" } }),
        json!({ "answer_size_px": { "at": "2026-11-11T12:00:00Z" } }),
    ] {
        assert_eq!(d.raw_sync(body(&d, bad.clone())).await.status, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(d.sync(vec![]).await.json()["settings"]["answer_size_px"]["value"], json!(30));
    // A share that would take the account's settings past 16 KB changes
    // nothing: each request may carry that much, and every response carries
    // them all.
    let big = |name: &str| json!({ name: { "value": "x".repeat(7_000), "at": "2026-11-11T12:00:00.000Z" } });
    for name in ["note_a", "note_b", "note_c"] {
        assert_eq!(d.raw_sync(body(&d, big(name))).await.status, StatusCode::OK);
    }
    let shared = d.sync(vec![]).await.json()["settings"].clone();
    assert!(shared.get("note_b").is_some() && shared.get("note_c").is_none(), "the third did not fit");
    assert_eq!(shared["answer_size_px"]["value"], json!(30));
    // Another account sees none of it.
    let mut bob = device(&app, "bob").await;
    assert_eq!(bob.sync(vec![]).await.json()["settings"], json!({}));
}

/// The next data an event stream sends, as text, or None if it sends nothing in `wait`.
async fn next_event(body: &mut axum::body::Body, wait: std::time::Duration) -> Option<String> {
    use http_body_util::BodyExt;
    let frame = tokio::time::timeout(wait, body.frame()).await.ok()??;
    frame.ok()?.into_data().ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// Telling the other devices (PLAN.md § The sync cycle → Telling the other
/// devices): a change one device syncs reaches the account's other devices'
/// event streams at once, not the stream of the device that made it nor
/// another account's; a sync that changes nothing tells no one; and the
/// stream checks the session and the account the tab runs as.
#[sqlx::test]
async fn other_devices_hear_of_a_change_at_once(pool: sqlx::PgPool) {
    let app = app(pool).await;
    let mut d = device(&app, "alice").await;
    let s = cascade(&app, &mut d, Setup::new(5)).await;
    let other = d.sibling(&app);
    let user = d.client.user_id.unwrap();
    let path = |dev: Uuid| format!("/api/sync/events?user={user}&device={dev}");
    let (status, mut theirs) = other.client.open_stream(&path(other.id)).await;
    assert_eq!(status, StatusCode::OK);
    let (_, mut mine) = d.client.open_stream(&path(d.id)).await;
    let mut bob = device(&app, "bob").await;
    let bob_user = bob.client.user_id.unwrap();
    let (_, mut bobs) = bob.client.open_stream(&format!("/api/sync/events?user={bob_user}&device={}", bob.id)).await;
    let short = std::time::Duration::from_millis(700);

    let o = d.op("set_cascade_settings", json!({ "cascade_id": s.cascade_id, "settings": { "show_hooks": false } }));
    assert_eq!(result(&d.sync(vec![o]).await, 0)["status"], "applied");
    let heard = next_event(&mut theirs, std::time::Duration::from_secs(5)).await.expect("the other device hears of it");
    // With data: EventSource drops an event without any.
    assert!(heard.contains("event: changed") && heard.contains("data: 1"), "{heard}");
    assert_eq!(next_event(&mut mine, short).await, None, "not the device that made it");
    assert_eq!(next_event(&mut bobs, short).await, None, "not another account");
    // A sync that applies nothing tells no one.
    d.sync(vec![]).await;
    assert_eq!(next_event(&mut theirs, short).await, None);
    // A change for all cascades on all devices is a change too.
    let body = json!({ "device_id": d.id, "app_version": 1, "cursor": d.cursor, "question_rows_for": [], "ops": [],
                       "settings": { "border_px": { "value": 4, "at": "2026-11-11T10:00:00Z" } } });
    assert_eq!(d.raw_sync(body).await.status, StatusCode::OK);
    assert!(next_event(&mut theirs, std::time::Duration::from_secs(5)).await.is_some());
    bob.sync(vec![]).await;

    // The account the tab runs as must be the session's, and there must be a session.
    assert_eq!(d.client.open_stream(&format!("/api/sync/events?user={bob_user}")).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(d.client.open_stream("/api/sync/events").await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(app.client().open_stream(&path(d.id)).await.0, StatusCode::UNAUTHORIZED);
}

/// An account's event streams are limited, per instance: how many it holds
/// open at once (`SYNC_STREAMS_PER_USER`) and how often it opens one
/// (`SYNC_STREAM_RATE_PER_MINUTE`). Each stream holds a connection and a task
/// for five minutes, and no other limit covers the route.
#[sqlx::test]
async fn an_account_s_event_streams_are_limited(pool: sqlx::PgPool) {
    let app = TestApp::with(pool, &[("SYNC_STREAMS_PER_USER", "2"), ("SYNC_STREAM_RATE_PER_MINUTE", "5")]).await;
    // Both accounts first: the opens below must fall well inside one minute.
    let bob = device(&app, "bob").await;
    let mut alice = device(&app, "alice").await;
    let user = alice.client.user_id.unwrap();
    let path = format!("/api/sync/events?user={user}&device={}", alice.id);
    let (status, first) = alice.client.open_stream(&path).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _second) = alice.client.open_stream(&path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(app.state.changes.open_streams(user), 2);
    // A third while two are open is refused, and takes no place.
    assert_eq!(alice.client.open_stream(&path).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(app.state.changes.open_streams(user), 2);
    // Another account's streams are its own.
    let bobs = format!("/api/sync/events?user={}&device={}", bob.client.user_id.unwrap(), bob.id);
    let (status, _bobs) = bob.client.open_stream(&bobs).await;
    assert_eq!(status, StatusCode::OK);
    // A stream the client closed gives its place back.
    drop(first);
    for _ in 0..50 {
        if app.state.changes.open_streams(user) < 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(app.state.changes.open_streams(user), 1);
    let (status, _third) = alice.client.open_stream(&path).await;
    assert_eq!(status, StatusCode::OK);
    // Four opens so far, the refused one among them: the fifth is the last of
    // this minute's, and is refused for the two that are open; the sixth is
    // refused for the minute's rate with a place free.
    assert_eq!(alice.client.open_stream(&path).await.0, StatusCode::TOO_MANY_REQUESTS);
    drop(_second);
    for _ in 0..50 {
        if app.state.changes.open_streams(user) < 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(app.state.changes.open_streams(user), 1);
    assert_eq!(alice.client.open_stream(&path).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(app.state.changes.open_streams(user), 1, "an open refused for its rate takes no place");
    // The sync itself is not limited by either.
    assert_eq!(alice.raw_sync(json!({ "device_id": alice.id, "app_version": 1, "cursor": null, "question_rows_for": [], "ops": [] })).await.status, StatusCode::OK);
}
