const express = require("express");
const { withClient, query } = require("./db");
const { createAppUser } = require("./auth");
const { directory, directoryWithStatus, requireMembership } = require("./sports-membership");
const { fetchWodBusterAthletes } = require("./wodbuster");
const { readAssessments, saveAssessment, references } = require("./hyrox-assessments");

function sportsOnly(user) {
  return ["atleta", "entrenador"].includes(user?.role);
}

function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function id(value) {
  const n = Number(value);
  check(Number.isSafeInteger(n) && n > 0, "Identificador inválido.");
  return n;
}

function field(value, max = 1000) {
  check(value == null || typeof value === "string", "Texto inválido.");
  const text = (value || "").trim();
  check(text.length <= max, "El texto supera el límite permitido.");
  return text;
}

function discipline(value) {
  check(["HYROX", "Fútbol"].includes(value), "Selecciona HYROX o fútbol.");
  return value;
}

async function transaction(work) {
  return withClient(async (client) => {
    await client.query("begin");
    try {
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (err) {
      await client.query("rollback");
      if (err.code === "23505") check(false, "Ya existe una cuenta o registro con estos datos.", 409);
      throw err;
    }
  });
}

async function createAccount(client, body) {
  const role = body.role;
  check(sportsOnly({ role }), "Perfil deportivo inválido.");
  let fullName = field(body.fullName, 150);
  let athleteId;
  if (role === "atleta") {
    athleteId = id(body.athleteId);
    const { rows: [athlete] } = await client.query(
      `select full_name from athletes where id = $1 and is_active and user_id is null
        and wodbuster_id is not null and classification in ('HYROX','Fútbol') for update`, [athleteId]
    );
    check(athlete, "La ficha no está activa o ya tiene una cuenta.", 409);
    fullName = athlete.full_name;
  }
  check(fullName, "Escribe el nombre del entrenador.");
  const user = await createAppUser({
    client, role, fullName, username: field(body.username, 80),
    password: body.password, mustChangePassword: true,
  });
  if (athleteId) await client.query("update athletes set user_id = $1 where id = $2", [user.id, athleteId]);
  return { id: user.id };
}

async function restoreAthlete(client, admin, userId) {
  const target = id(userId);
  check(admin.role === "administrador" && id(admin.id) !== target, "No puedes cambiar tu propio perfil.", 403);
  const result = await client.query(`
    update app_users u set role = 'atleta', updated_at = now()
    where u.id = $1 and u.role = 'administrador' and not u.is_active
      and exists (select 1 from athletes a where a.user_id = u.id and a.is_active
        and a.wodbuster_id is not null and a.classification in ('HYROX','Fútbol'))
      and not exists (select 1 from sport_roster where coach_id = u.id)
      and not exists (select 1 from class_programs where coach_id = u.id)
    returning u.id`, [target]);
  check(result.rowCount, "Solo puedes recuperar una cuenta inactiva vinculada a un atleta sin funciones de entrenador.", 409);
  await client.query("delete from app_sessions where user_id = $1", [target]);
}

async function linkCoachAthlete(client, body) {
  const coachId = id(body.coachId);
  const { rows: [athlete] } = await client.query(`
    update athletes a set user_id = u.id, updated_at = now()
    from app_users u
    where u.id = $1 and u.is_active and u.role = 'entrenador'
      and a.id = $2 and a.is_active and a.user_id is null and a.wodbuster_id is not null
      and a.classification in ('HYROX','Fútbol')
      and not exists (select 1 from athletes where user_id = u.id)
    returning a.id, a.classification`, [coachId, id(body.athleteId)]);
  check(athlete, "Revisa que el entrenador y la ficha estén activos y sin otro vínculo.", 409);
  await assignRoster(client, { coachId, athleteId: athlete.id, sport: athlete.classification });
}

async function assignRoster(client, body) {
  const args = [id(body.coachId), id(body.athleteId), discipline(body.sport)];
  const result = await client.query(`
    insert into sport_roster (coach_id, athlete_id, sport)
    select u.id, a.id, $3 from app_users u cross join athletes a
    join app_users au on au.id = a.user_id and au.role in ('atleta','entrenador') and au.is_active
    where u.id = $1 and u.role = 'entrenador' and u.is_active and a.id = $2 and a.is_active
      and a.classification = $3 and a.wodbuster_id is not null
    on conflict do nothing returning athlete_id`, args);
  check(result.rowCount, "Revisa las cuentas activas o si la asignación ya existe.", 409);
}

async function publish(client, user, body) {
  const coach = user.role === "entrenador" ? user.id : id(body.coachId);
  const sport = discipline(body.sport);
  check(Array.isArray(body.athleteIds) && body.athleteIds.length <= 200, "Lista de atletas inválida.");
  const athletes = [...new Set(body.athleteIds.map(id))];
  check(athletes.length, "Selecciona al menos un atleta.");
  const roster = await client.query(`
    select a.id from sport_roster r join athletes a on a.id = r.athlete_id and a.is_active
    join app_users au on au.id = a.user_id and au.is_active and au.role in ('atleta','entrenador')
    join app_users cu on cu.id = r.coach_id and cu.is_active and cu.role = 'entrenador'
    where r.coach_id = $1 and r.sport = $2 and a.classification = $2 and a.id = any($3::bigint[])`, [coach, sport, athletes]);
  check(roster.rowCount === athletes.length, "Solo puedes asignar atletas de tu grupo y disciplina.", 403);
  const targets = sport === "HYROX" ? await references(client, athletes, !body.programId && Array.isArray(body.items) ? body.items : []) : {};
  let programId;
  if (body.programId) {
    check(user.role === "administrador", "Solo el administrador puede vincular clases existentes.", 403);
    programId = id(body.programId);
    const linked = await client.query(`
      update class_programs p set sport = $2, coach_id = $3, updated_by_user_id = $4, updated_at = now()
      where p.id = $1 and p.sport is null and p.is_active
        and exists (select 1 from class_program_items where class_program_id = p.id)
        and not exists (select 1 from class_program_enrollments where class_program_id = p.id)
      returning id`, [programId, sport, coach, user.id]);
    check(linked.rowCount, "La clase ya tiene inscritos, no tiene ejercicios o no está disponible.", 409);
  } else {
    const title = field(body.title, 160);
    const date = field(body.date, 10);
    check(title && /^\d{4}-\d{2}-\d{2}$/.test(date) && !isNaN(Date.parse(date)) &&
      new Date(date).toISOString().slice(0,10) === date, "Indica el título y una fecha válida.");
    check(Array.isArray(body.items) && body.items.length && body.items.length <= 80, "Agrega de 1 a 80 ejercicios.");
    const { rows: [program] } = await client.query(`
      insert into class_programs (class_date, title, method_id, sport, coach_id, created_by_user_id, updated_by_user_id)
      select $1, $2, id, $3, $4, $5, $5 from programming_methods where id = $6 and is_active returning id`,
      [date, title, sport, coach, user.id, id(body.methodId)]);
    check(program, "Método inválido.");
    programId = program.id;
    for (const [i, item] of body.items.entries()) {
      const saved = await client.query(`
        insert into class_program_items (class_program_id, sort_order, exercise_id, prescription)
        select $1, $2, id, $3 from programming_exercises where id = $4 and is_active
        returning (select name from programming_exercises where id = $4) as name`,
        [programId, i + 1, field(item.prescription, 300), id(item.exerciseId)]);
      check(saved.rowCount, "Ejercicio no disponible.");
      if (sport === "HYROX" && item.reference) {
        check(require("../hyrox").referenceFor(saved.rows[0].name)?.key === item.reference,
          "La prueba de referencia no corresponde al ejercicio.");
      }
    }
  }
  await client.query(`
    insert into class_program_enrollments (class_program_id, athlete_id, created_by_user_id, updated_by_user_id, hyrox_targets)
    select $1, athlete_id, $3, $3, coalesce($4::jsonb -> athlete_id::text, '{}')
    from unnest($2::bigint[]) athlete_id`, [programId, athletes, user.id, targets]);
  return { id: programId };
}

async function readSessions(db, user) {
  const { rows } = await db.query(`
    select e.id, e.athlete_id as "athleteId", a.full_name as athlete, p.title, p.sport,
      p.class_date::text as date, p.is_active as active, p.general_notes as instructions,
      p.coach_id as "coachId", c.full_name as coach, e.sport_status as status,
      e.sport_revision as revision, e.review_note as feedback, e.general_notes as notes,
      coalesce(json_agg(json_build_object(
        'id', i.id, 'exerciseId', i.exercise_id, 'name', x.name, 'plan', i.prescription,
        'target', e.hyrox_targets -> i.sort_order::text,
      'weightPlan', i.weight_text, 'repsPlan', i.repetition_text, 'hint', concat_ws(' · ', nullif(i.condition_notes,''), nullif(i.coach_notes,'')),
        'weight', r.result_weight_text, 'time', r.result_time_text, 'reps', r.repetitions,
        'notes', r.result_notes, 'skipped', r.skipped
      ) order by i.sort_order, i.id) filter (where i.id is not null), '[]') as items
    from class_program_enrollments e
    join class_programs p on p.id = e.class_program_id and p.sport is not null
    join athletes a on a.id = e.athlete_id
    join app_users c on c.id = p.coach_id
    join class_program_items i on i.class_program_id = p.id
    join programming_exercises x on x.id = i.exercise_id
    left join class_program_enrollment_results r on r.enrollment_id = e.id and r.item_sort_order = i.sort_order
    where ($1 = 'administrador' or ($1 = 'entrenador' and p.coach_id = $2)
       or ($1 = 'atleta' and a.user_id = $2 and a.is_active and a.classification = p.sport
         and (p.sport <> 'HYROX' or exists (select 1 from hyrox_assessments h
           where h.athlete_id = a.id and h.status = 'approved'))))
    group by e.id, a.id, p.id, c.id
    order by p.class_date asc, p.id asc, e.id asc`, [user.role, user.id]);
  const previous = new Map();
  for (const row of rows) {
    for (const item of row.items) {
      const key = [row.athleteId, row.sport, item.exerciseId].join(":");
      item.previous = previous.get(key) || null;
      if (["approved", "submitted"].includes(row.status) && !item.skipped) {
        previous.set(key, { date: row.date, weight: item.weight, time: item.time, reps: item.reps });
      }
    }
  }
  return rows.reverse();
}

async function saveSession(client, user, enrollmentId, body) {
  const { rows: [row] } = await client.query(`
    select e.*, p.coach_id, p.is_active, p.class_date <= (now() at time zone 'America/Bogota')::date as started
    from class_program_enrollments e join class_programs p on p.id = e.class_program_id
    join athletes a on a.id = e.athlete_id
    where e.id = $1 and p.sport is not null and (
      $2 = 'administrador' or ($2 = 'entrenador' and p.coach_id = $3)
      or ($2 = 'atleta' and a.user_id = $3 and a.is_active and a.classification = p.sport
        and (p.sport <> 'HYROX' or exists (select 1 from hyrox_assessments h
          where h.athlete_id = a.id and h.status = 'approved'))))
    for update of e, p`, [id(enrollmentId), user.role, user.id]);
  check(row, "Sesión no disponible.", 404);
  check(row.is_active && row.started, "La sesión está inactiva o aún no ha llegado su fecha.", 409);
  check(row.sport_revision === body.revision, "El registro cambió. Recarga antes de continuar.", 409);
  if (user.role !== "atleta") {
    check(row.sport_status === "submitted" && ["returned", "approved"].includes(body.status), "No hay un envío pendiente.", 409);
    const feedback = field(body.feedback);
    check(body.status !== "returned" || feedback, "Indica qué debe corregir el atleta.");
    await client.query(`
      update class_program_enrollments set sport_status = $2, review_note = $3, reviewed_by = $4,
        reviewed_at = now(), updated_at = now(), updated_by_user_id = $4, sport_revision = sport_revision + 1
      where id = $1`, [row.id, body.status, feedback, user.id]);
    return;
  }
  check(["draft", "returned"].includes(row.sport_status), "El registro ya fue enviado.", 409);
  check(["draft", "submitted"].includes(body.status), "Estado inválido.");
  const { rows: items } = await client.query(`
    select i.id, i.sort_order, x.name from class_program_items i join programming_exercises x on x.id = i.exercise_id
    where i.class_program_id = $1`, [row.class_program_id]);
  check(Array.isArray(body.items) && body.items.length === items.length && items.length, "Revisa los ejercicios de la sesión.");
  const byId = new Map(body.items.map((item) => [id(item?.id), item]));
  for (const exercise of items) {
    const item = byId.get(Number(exercise.id));
    check(item && typeof item.skipped === "boolean", "Ejercicio inválido.");
    const skipped = item.skipped;
    const weight = skipped ? "" : field(item.weight, 40);
    const time = skipped ? "" : field(item.time, 40);
    const reps = skipped || item.reps == null || item.reps === "" ? null : Number(item.reps);
    check(reps === null || (Number.isInteger(reps) && reps >= 0 && reps <= 100000), "Repeticiones inválidas.");
    const notes = field(item.notes);
    check(body.status === "draft" || skipped || weight || time || reps !== null || notes,
      "Completa cada ejercicio o márcalo como no realizado.");
    await client.query(`
      insert into class_program_enrollment_results
        (enrollment_id, item_sort_order, exercise_name_snapshot, result_weight_text,
         result_time_text, repetitions, skipped, result_notes, updated_by_user_id)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      on conflict (enrollment_id,item_sort_order) do update set
        result_weight_text = excluded.result_weight_text, result_time_text = excluded.result_time_text,
        repetitions = excluded.repetitions, skipped = excluded.skipped, result_notes = excluded.result_notes,
        updated_by_user_id = excluded.updated_by_user_id, updated_at = now()`,
      [row.id, exercise.sort_order, exercise.name, weight, time, reps, skipped, notes, user.id]);
  }
  await client.query(`
    update class_program_enrollments set sport_status = $2, general_notes = $3, updated_by_user_id = $4,
      updated_at = now(), sport_revision = sport_revision + 1 where id = $1`,
    [row.id, body.status, field(body.notes), user.id]);
}

async function classify(client, person, classification, existingId) {
  check(person?.name, "No se encontró el atleta o falta su nombre en WodBuster.");
  if (classification !== "Normal") discipline(classification);
  let row;
  if (existingId) {
    const result = await client.query(`
      update athletes set wodbuster_id = $1, full_name = $2, classification = $3, updated_at = now()
      where id = $4 and wodbuster_id is null and is_active returning id`,
    [person.id, person.name, classification, id(existingId)]);
    row = result.rows[0];
    check(row, "La ficha ya tiene un vínculo o está inactiva.", 409);
  } else {
    const result = await client.query(`
      insert into athletes (wodbuster_id, full_name, classification) values ($1,$2,$3)
      on conflict (wodbuster_id) where wodbuster_id is not null do update
      set full_name = excluded.full_name, classification = excluded.classification, updated_at = now()
      returning id`, [person.id, person.name, classification]);
    row = result.rows[0];
  }
  await client.query("delete from sport_roster where athlete_id = $1 and sport <> $2", [row.id, classification]);
  await client.query(`
    insert into sport_roster (coach_id, athlete_id, sport)
    select u.id, a.id, a.classification from athletes a
    join app_users u on u.id = a.user_id and u.role = 'entrenador' and u.is_active
    where a.id = $1 and a.is_active and a.classification in ('HYROX','Fútbol')
    on conflict do nothing`, [row.id]);
  return row;
}

function sportsView(user, personal) {
  return personal && user.role === "entrenador"
    ? { ...user, role: "atleta", roleLabel: "Atleta", isCoach: true }
    : user;
}

function sportsRouter() {
  const router = express.Router();
  const route = (roles, handler) => async (req, res, next) => {
    try {
      check(roles.includes(req.authUser?.role), "Sin acceso a esta operación.", 403);
      if (req.query.personal === "1") {
        req.authUser = sportsView(req.authUser, true);
        check(roles.includes(req.authUser.role), "Sin acceso a esta operación.", 403);
      }
      res.set("Cache-Control", "no-store");
      if (req.authUser.role === "atleta") await requireMembership({ query }, req.authUser);
      res.json(await handler(req) || { ok: true });
    } catch (err) { next(err); }
  };
  const admin = ["administrador"];
  const staff = [...admin, "entrenador"];
  router.get("/dashboard", route([...staff, "atleta"], async ({ authUser: user }) => {
    const data = { user, sessions: await readSessions({ query }, user), assessments: await readAssessments({ query }, user) };
    if (user.role === "atleta") return { ...data, canSwitch: user.isCoach === true };
    const isAdmin = user.role === "administrador";
    data.roster = (await query(`
      select r.sport, r.coach_id as "coachId", a.id, a.full_name as name, u.full_name as coach,
        a.user_id = r.coach_id as "isSelf"
      from sport_roster r join athletes a on a.id = r.athlete_id and a.is_active
      join app_users u on u.id = r.coach_id and u.is_active
      join app_users au on au.id = a.user_id and au.is_active
      where a.classification = r.sport and ($1 or r.coach_id = $2) order by a.full_name`, [isAdmin, user.id])).rows;
    data.canSwitch = !isAdmin && data.roster.some(a => a.isSelf);
    data.methods = (await query("select id, name from programming_methods where is_active order by sort_order, name")).rows;
    data.exercises = (await query("select id, name from programming_exercises where is_active order by name")).rows;
    if (isAdmin) {
      data.coaches = (await query("select id, full_name as name from app_users where role = 'entrenador' and is_active order by full_name")).rows;
      data.sportAdmins = (await query(`
        select u.id, u.username, u.is_active as "isActive", a.full_name as name, a.classification,
          (exists (select 1 from sport_roster where coach_id = u.id)
            or exists (select 1 from class_programs where coach_id = u.id)) as "hasCoachWork"
        from app_users u join athletes a on a.user_id = u.id
        where u.role = 'administrador' and a.is_active and a.wodbuster_id is not null
          and a.classification in ('HYROX','Fútbol')
        order by u.username`)).rows;
      data.athletes = (await query(`select id, full_name as name, user_id as "userId", wodbuster_id as "externalId",
        classification from athletes where is_active order by full_name`)).rows;
      data.classes = (await query(`
        select p.id, p.title, p.class_date::text as date from class_programs p
        where p.is_active and p.sport is null and exists (select 1 from class_program_items i where i.class_program_id = p.id)
        and not exists (select 1 from class_program_enrollments e where e.class_program_id = p.id)
        order by p.class_date desc`)).rows;
    }
    return data;
  }));
  router.get("/wodbuster/fields", route(admin, async () => {
    const rows = await fetchWodBusterAthletes(false);
    return { fields: [...new Set(rows.slice(0, 10).flatMap(Object.keys))] };
  }));
  router.get("/wodbuster", route(admin, () => directoryWithStatus()));
  router.post("/classify", route(admin, async ({ body }) => {
    const person = (await directory(false)).get(String(body.externalId));
    return transaction((client) => classify(client, person, body.classification, body.existingId));
  }));
  router.post("/accounts", route(admin, ({ body }) => transaction((client) => createAccount(client, body))));
  router.post("/accounts/:id/restore-athlete", route(admin, ({ authUser, params }) =>
    transaction((client) => restoreAthlete(client, authUser, params.id))));
  router.post("/coach-athlete", route(admin, ({ body }) => transaction((client) => linkCoachAthlete(client, body))));
  router.post("/roster", route(admin, ({ body }) => transaction((client) => assignRoster(client, body))));
  router.post("/sessions", route(staff, ({ body, authUser }) => transaction((client) => publish(client, authUser, body))));
  router.put("/assessments/:id", route([...staff, "atleta"], ({ body, authUser, params }) =>
    transaction((client) => saveAssessment(client, authUser, id(params.id), body))));
  router.put("/sessions/:id", route([...staff, "atleta"], ({ body, authUser, params }) =>
    transaction((client) => saveSession(client, authUser, params.id, body))));
  return router;
}

module.exports = { sportsRouter, sportsOnly, sportsView, readSessions, saveSession, publish, assignRoster, createAccount, classify, linkCoachAthlete, restoreAthlete };
