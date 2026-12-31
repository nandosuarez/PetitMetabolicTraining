const hyrox = require("../hyrox");

function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

async function readAssessments(db, user) {
  const { rows } = await db.query(`
    select a.id as "athleteId", a.full_name as athlete, h.id, h.status, h.marks,
      h.revision, h.review_note as feedback, h.updated_at as "updatedAt", h.approved_at as "approvedAt"
    from athletes a left join hyrox_assessments h on h.athlete_id = a.id
    where a.is_active and a.classification = 'HYROX' and a.user_id is not null
      and ($1 = 'administrador' or ($1 = 'atleta' and a.user_id = $2)
        or ($1 = 'entrenador' and exists (select 1 from sport_roster r
          where r.athlete_id = a.id and r.coach_id = $2 and r.sport = 'HYROX')))
    order by a.full_name, a.id, h.id desc`, [user.role, user.id]);
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.athleteId)) groups.set(row.athleteId, {
      athleteId: row.athleteId, athlete: row.athlete, history: [], current: null,
    });
    const group = groups.get(row.athleteId);
    if (row.status === "approved") group.history.push(row);
    else if (row.id) group.current = row;
  }
  return [...groups.values()];
}

async function saveAssessment(client, user, athleteId, body) {
  const { rows: [athlete] } = await client.query(`
    select a.id from athletes a where a.id = $1 and a.is_active and a.classification = 'HYROX'
      and a.user_id is not null and ($2 = 'administrador' or ($2 = 'atleta' and a.user_id = $3)
        or ($2 = 'entrenador' and exists (select 1 from sport_roster r where r.athlete_id = a.id
          and r.coach_id = $3 and r.sport = 'HYROX'))) for update of a`, [athleteId, user.role, user.id]);
  check(athlete, "Evaluación no disponible.", 404);
  const { rows: [current] } = await client.query(
    "select * from hyrox_assessments where athlete_id = $1 and status <> 'approved' for update", [athleteId]
  );
  check((current?.revision ?? 0) === body.revision && String(current?.id || "") === String(body.id || ""),
    "La evaluación cambió. Recarga antes de continuar.", 409);
  if (user.role === "atleta") {
    check(!current || current.status !== "submitted", "La evaluación ya está en revisión.", 409);
    check(["draft", "submitted"].includes(body.status), "Estado inválido.");
    const single = body.testKey !== undefined;
    const test = single && hyrox.tests.find(t => t.key === body.testKey);
    if (single) check(test && body.status === "draft", "Selecciona una prueba válida para guardar.");
    let marks;
    try {
      marks = hyrox.validate(single ? { [test.key]: body.marks?.[test.key] } : body.marks, body.status === "submitted");
    }
    catch (err) { check(false, err.message); }
    if (single) {
      check(marks[test.key]?.value && (!test.load || marks[test.key].load), "Completa los datos de " + test.title + ".");
      marks = { ...current?.marks, ...marks };
    }
    let result;
    if (!current) {
      result = await client.query("insert into hyrox_assessments (athlete_id, marks, status) values ($1,$2,$3) returning id, revision",
        [athleteId, marks, body.status]);
    } else {
      result = await client.query(`update hyrox_assessments set marks = $2, status = $3,
        revision = revision + 1, updated_at = now() where id = $1 returning id, revision`, [current.id, marks, body.status]);
    }
    return { ...result.rows[0], marks, status: body.status, feedback: current?.review_note || "" };
  }
  check(current?.status === "submitted" && ["approved", "returned"].includes(body.status),
    "No hay una evaluación pendiente de revisión.", 409);
  const feedback = typeof body.feedback === "string" ? body.feedback.trim() : "";
  check(feedback.length <= 1000 && (body.status !== "returned" || feedback), "Indica el motivo de la corrección.");
  await client.query(`update hyrox_assessments set status = $2, review_note = $3, reviewed_by = $4,
    approved_at = case when $2 = 'approved' then now() end, updated_at = now(), revision = revision + 1
    where id = $1`, [current.id, body.status, feedback, user.id]);
}

async function references(client, athletes, items) {
  const { rows } = await client.query(`
    select distinct on (athlete_id) athlete_id, id, marks from hyrox_assessments
    where athlete_id = any($1::bigint[]) and status = 'approved' order by athlete_id, id desc`, [athletes]);
  check(rows.length === athletes.length, "Cada atleta HYROX debe tener una evaluación aprobada.", 409);
  const result = {};
  for (const row of rows) {
    const targets = {};
    for (const [index, item] of items.entries()) {
      if (!item.reference && !item.percent && !item.plan) continue;
      const test = hyrox.tests.find(t => t.key === item.reference);
      if (item.plan) {
        try {
          targets[index + 1] = { assessmentId: row.id, title: test.title,
            label: hyrox.goal(test, item.plan), value: hyrox.goal(test, item.plan, row.marks[test.key].value) };
        } catch (err) { check(false, err.message); }
        continue;
      }
      const percent = Number(item.percent);
      check(test && Number.isFinite(percent) && percent > 0 && percent <= 100, "Selecciona una prueba y un porcentaje entre 1 y 100.");
      targets[index + 1] = {
        assessmentId: row.id, title: test.title, percent, value: hyrox.target(test, row.marks[test.key].value, percent),
      };
    }
    result[row.athlete_id] = targets;
  }
  return result;
}

module.exports = { readAssessments, saveAssessment, references };
