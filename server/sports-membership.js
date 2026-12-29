const { fetchWodBusterAthletes } = require("./wodbuster");

function fail(message, status = 503) {
  throw Object.assign(new Error(message), { status });
}

function value(row, keys) {
  const key = Object.keys(row).find((k) => keys.includes(k.toLowerCase()));
  return key ? row[key] : null;
}

function externalId(row) {
  const id = value(row, ["idatleta", "atletaid", "idusuario", "usuarioid", "id"]);
  if ((typeof id !== "string" && !Number.isSafeInteger(id)) || !String(id).trim() || String(id).length > 100) {
    fail("No se reconoce el identificador de WodBuster. Revisa los campos del listado.");
  }
  return String(id).trim();
}

async function directory(onlyActive, fetchRows = fetchWodBusterAthletes) {
  const rows = await fetchRows(onlyActive);
  const map = new Map();
  for (const row of rows) {
    const id = externalId(row);
    if (map.has(id)) fail("WodBuster devolvió identificadores repetidos. No se puede verificar el acceso.");
    const name = String(value(row, ["nombrecompleto", "fullname"]) ||
      [value(row, ["nombre", "name"]), value(row, ["apellidos", "apellido", "lastname"])].filter(Boolean).join(" ")).trim();
    const alias = value(row, ["nombreusuario", "nombredeusuario", "username", "usuario", "alias", "nick", "nickname", "apodo"]);
    const username = typeof alias === "string" ? alias.trim() : "";
    map.set(id, { id, name, ...(username && username !== name ? { username } : {}) });
  }
  return map;
}

async function activeIds(fetchRows) {
  // SoloActivos includes single sessions and courtesy days, even after a plan expires.
  return new Set((await directory(true, fetchRows)).keys());
}

async function directoryWithStatus(fetchRows = fetchWodBusterAthletes) {
  const people = await directory(false, fetchRows);
  const active = await activeIds(fetchRows);
  return [...people.values()].map(person => ({
    ...person, status: active.has(person.id) ? "Activo en WodBuster" : "Inactivo en WodBuster",
  }));
}

async function requireMembership(db, user, fetchRows = fetchWodBusterAthletes) {
  const { rows: [athlete] } = await db.query(
    "select wodbuster_id from athletes where user_id = $1 and is_active and classification in ('HYROX','Fútbol')",
    [user.id]
  );
  if (!athlete?.wodbuster_id) fail("Tu cuenta no tiene acceso deportivo habilitado en Petit.", 403);
  const active = await activeIds(fetchRows);
  if (!active.has(athlete.wodbuster_id)) {
    fail("Tu cuenta no figura como activa en WodBuster. Consulta con recepción.", 403);
  }
}

module.exports = { directory, directoryWithStatus, requireMembership };
