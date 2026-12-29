"use strict";

const el = (id) => document.getElementById(id);
const safe = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date());
const day = (date) => date.split("-").reverse().join("/");
const labels = { draft: "Por registrar", submitted: "En revisión", returned: "Por corregir", approved: "Aprobada" };
let data;
let tab = "pending";
let busy = false;
const personal = new URLSearchParams(location.search).get("personal") === "1";
const personalLink = el("personal-link");
if (personal) {
  personalLink.href = location.pathname;
  personalLink.textContent = "Volver a mi equipo";
  personalLink.hidden = false;
}

function message(text, error = false) {
  el("message").textContent = text;
  el("message").classList.toggle("error", error);
}

async function request(path, method = "GET", body) {
  if (personal && path.startsWith("sports/")) path += "?personal=1";
  const res = await fetch("/api/" + path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  });
  if (res.status === 401) location.replace("./");
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(result.error || "No fue posible completar la solicitud."), { status: res.status });
  return result;
}

function choices(list, prompt) {
  return `<option value="">${prompt}</option>` + list.map((item) =>
    `<option value="${safe(item.id)}">${safe(item.name)} · #${safe(item.id)}</option>`).join("");
}

const sports = '<option>HYROX</option><option>Fútbol</option>';
function setupDirectory() {
  const form = el("classification");
  const select = form.elements.namedItem("externalId");
  const search = el("wb-search");
  const status = el("wb-status");
  let people = [];
  const normalize = value => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  search.oninput = () => {
    const term = normalize(search.value);
    const matches = people.filter(p => [p.name, p.username, p.id].some(value => value && normalize(value).includes(term)));
    select.innerHTML = choices(matches.map(p => ({
      ...p, name: [p.name, p.username].filter(Boolean).join(" · ") || "Sin nombre"
    })), matches.length ? "Selecciona una persona" : "Sin coincidencias");
    if (matches.length === 1) select.value = matches[0].id;
    select.onchange();
    if (!select.value) status.textContent = matches.length + " de " + people.length + " personas en WodBuster.";
  };
  el("wb-load").onclick = async () => {
    status.textContent = "Consultando WodBuster...";
    form.hidden = true;
    try {
      people = await request("sports/wodbuster");
      people.sort((a, b) => a.name.localeCompare(b.name, "es"));
      search.value = "";
      search.oninput();
      form.hidden = !people.length;
    } catch (err) { status.textContent = err.message; }
  };
  el("wb-fields").onclick = async () => {
    try {
      const result = await request("sports/wodbuster/fields");
      status.textContent = "Campos de WodBuster: " + (result.fields.join(", ") || "Sin registros");
    } catch (err) { status.textContent = err.message; }
  };
  select.onchange = () => {
    const person = people.find((p) => p.id === select.value);
    const linked = data.athletes.find((a) => a.externalId === select.value);
    form.elements.namedItem("classification").value = linked?.classification || "Normal";
    form.elements.namedItem("existingId").value = "";
    el("wb-existing").hidden = !!linked;
    el("wb-existing").querySelector("select").disabled = !!linked;
    status.textContent = person ? person.status + " · " +
      (linked ? "Ficha Petit #" + linked.id : "Sin vincular") : "Selecciona una persona.";
  };
  form.onsubmit = (event) => submit(event, "sports/classify", "POST",
    Object.fromEntries(new FormData(form)), "Clasificación guardada.");
}

function management() {
  const admin = data.user.role === "administrador";
  const coach = admin ? `<label>Entrenador<select name="coachId" required>${choices(data.coaches, "Selecciona")}</select></label>` : "";
  el("management").hidden = false;
  el("management").innerHTML = (admin ? `
    <details><summary>Personas de WodBuster</summary>
      <p>Consulta la vigencia y clasifica en Petit. Usuario normal no tiene acceso a entrenamientos.</p>
      <div class="actions">
        <button type="button" class="primary-button" id="wb-load">Consultar WodBuster</button>
        <button type="button" class="ghost-button" id="wb-fields">Verificar campos</button>
      </div>
      <p id="wb-status" role="status"></p>
      <form id="classification" hidden>
        <label>Buscar en WodBuster<input type="search" id="wb-search" placeholder="Nombre, usuario o ID" autocomplete="off"></label>
        <div class="fields">
          <label>Persona en WodBuster<select name="externalId" required></select></label>
          <label>Clasificación<select name="classification"><option value="Normal">Usuario normal</option>${sports}</select></label>
          <label id="wb-existing">Ficha de Petit<select name="existingId">
            ${choices(data.athletes.filter(a => !a.externalId), "Crear ficha nueva")}
          </select></label>
        </div>
        <div class="actions"><button class="primary-button">Guardar clasificación</button></div>
      </form>
    </details>
    ${data.sportAdmins?.length ? `<details open><summary>Recuperar perfil de atleta</summary>
      <p>Estas cuentas figuran como administradores y tienen ficha deportiva. Comprueba el usuario e inactívalo en Usuarios antes de corregir el perfil.</p>
      ${data.sportAdmins.map(u => `<div class="actions">
        <strong>${safe(u.username)} · ${safe(u.name)} · ${safe(u.classification)}</strong>
        ${u.hasCoachWork ? "Revisar: tiene asignaciones de entrenador." : u.isActive ? "Inactivar primero en Usuarios." :
          `<button type="button" class="primary-button" data-restore="${safe(u.id)}">Restaurar como atleta</button>`}
      </div>`).join("")}
    </details>` : ""}
    <details><summary>Crear acceso deportivo</summary>
      <p>Primero clasifica a la persona de WodBuster como HYROX o fútbol. El usuario cambiará su contraseña al entrar.</p>
      <form id="account" autocomplete="off">
        <div class="fields">
          <label>Perfil<select name="role"><option value="atleta">Atleta</option><option value="entrenador">Entrenador</option></select></label>
          <label id="athlete-field">Ficha de atleta<select name="athleteId" required>
            ${choices(data.athletes.filter((a) => a.externalId && a.classification !== "Normal" && !a.userId), "Sin cuenta asignada")}
          </select></label>
          <label id="coach-field" hidden>Nombre completo<input name="fullName" maxlength="150"></label>
          <label>Usuario<input required name="username" maxlength="80" autocomplete="off"></label>
          <label>Contraseña temporal<input type="password" required minlength="10" name="password" autocomplete="new-password"></label>
        </div>
        <div class="actions"><button class="primary-button">Crear cuenta</button></div>
      </form>
    </details>
    <details><summary>Vincular entrenador como atleta</summary>
      <p>Selecciona la cuenta del entrenador y su propia ficha de WodBuster. Se añadirá a su grupo sin crear otra cuenta.</p>
      <form id="coach-athlete"><div class="fields">
        <label>Entrenador<select name="coachId" required>
          ${choices(data.coaches.filter(c => !data.athletes.some(a => String(a.userId) === String(c.id))), "Selecciona")}
        </select></label>
        <label>Ficha personal<select name="athleteId" required>
          ${choices(data.athletes.filter(a => a.externalId && a.classification !== "Normal" && !a.userId)
            .map(a => ({ ...a, name: a.name + " · " + a.classification })), "Selecciona")}
        </select></label>
      </div><div class="actions"><button class="primary-button">Vincular y agregar al grupo</button></div></form>
    </details>
    <details><summary>Configurar grupos</summary>
      <p>Asigna cada atleta a su entrenador una sola vez. La disciplina viene de su ficha.</p>
      <form id="roster"><div class="fields">${coach}
        <label>Atleta con cuenta<select name="athleteId" required>${choices(data.athletes.filter(a => a.userId && a.classification !== "Normal")
          .map(a => ({ ...a, name: a.name + " · " + a.classification })), "Selecciona")}</select></label>
      </div><div class="actions"><button class="primary-button">Agregar al grupo</button></div></form>
    </details>` : "") + `
    <details><summary>Programar sesión</summary>
      <form id="publish">
        <label>Grupo<select name="group" required></select></label>
        <div id="group-info" aria-live="polite"></div>
        <div id="session-setup" hidden>
        <div class="fields">${admin ? `<label>Clase de Programación<select name="programId">${choices(data.classes.map((c) =>
          ({ id: c.id, name: day(c.date) + " · " + c.title })), "Crear sesión nueva")}</select></label>` : ""}
        </div>
        <div id="new-class">
          <div class="fields">
            <label>Fecha<input type="date" name="date" value="${today()}" required></label>
            <label>Sesión<input name="title" maxlength="160" required placeholder="Ej. Fuerza y resistencia"></label>
            <label>Método<select name="methodId" required>${choices(data.methods, "Selecciona")}</select></label>
          </div>
          <div id="exercises"></div>
          <button type="button" id="add" class="ghost-button">Agregar ejercicio</button>
        </div>
        <div class="actions"><button class="primary-button">Publicar sesión</button></div>
        </div>
      </form>
    </details>`;
  if (admin) {
    setupDirectory();
    for (const button of el("management").querySelectorAll("[data-restore]")) {
      button.onclick = event => {
        const user = data.sportAdmins.find(u => String(u.id) === button.dataset.restore);
        if (confirm("¿Devolver a " + user.username + " el perfil de atleta? La cuenta seguirá inactiva hasta que la actives en Usuarios.")) {
          submit(event, "sports/accounts/" + user.id + "/restore-athlete", "POST", {}, "Perfil de atleta restaurado. Activa la cuenta en Usuarios.");
        }
      };
    }
    const account = el("account");
    account.role.onchange = () => {
      const athlete = account.role.value === "atleta";
      el("athlete-field").hidden = !athlete;
      el("coach-field").hidden = athlete;
      account.athleteId.required = athlete;
      account.fullName.required = !athlete;
    };
    account.onsubmit = (event) => submit(event, "sports/accounts", "POST", Object.fromEntries(new FormData(account)), "Cuenta creada.");
    const link = el("coach-athlete");
    link.onsubmit = (event) => submit(event, "sports/coach-athlete", "POST",
      Object.fromEntries(new FormData(link)), "Entrenador vinculado a su ficha y agregado a su grupo.");
    el("roster").onsubmit = (event) => {
      const body = Object.fromEntries(new FormData(el("roster")));
      body.sport = data.athletes.find(a => String(a.id) === body.athleteId)?.classification;
      submit(event, "sports/roster", "POST", body, "Atleta asignado.");
    };
  }
  const form = el("publish");
  const groups = new Map();
  for (const member of data.roster) {
    const key = member.coachId + ":" + member.sport;
    if (!groups.has(key)) groups.set(key, { ...member, members: [] });
    groups.get(key).members.push(member);
  }
  const groupSelect = form.elements.namedItem("group");
  groupSelect.add(new Option("Selecciona un grupo", ""));
  for (const [key, group] of groups) {
    groupSelect.add(new Option(group.sport + (admin ? " · " + group.coach : "") + " · " + group.members.length + " atletas", key));
  }
  if (groups.size === 1) groupSelect.selectedIndex = 1;
  function showAthletes() {
    const group = groups.get(groupSelect.value);
    el("session-setup").hidden = !group;
    el("group-info").innerHTML = group ? `<h3>¿Quiénes entrenan?</h3><div id="athletes" class="roster">${group.members.map(a => {
      const ready = a.sport !== "HYROX" || data.assessments?.some(g => String(g.athleteId) === String(a.id) && g.history.length);
      const self = a.isSelf ? (admin ? " · Entrenador" : " · Yo") : "";
      return `<label class="check"><input type="checkbox" name="athleteIds" value="${a.id}" ${ready ? "" : "disabled"}>${safe(a.name)}${self}${ready ? "" : " · Evaluación pendiente"}</label>`;
    }).join("")}</div>` : groups.size ? "Elige el grupo para ver sus atletas." :
      admin ? "Agrega atletas en Configurar grupos para programar una sesión." : "El administrador aún no te ha asignado atletas.";
    for (const row of el("exercises").children) row.querySelector("select").onchange();
  }
  groupSelect.onchange = showAthletes;
  if (admin) {
    form.programId.onchange = () => {
      el("new-class").hidden = Boolean(form.programId.value);
      el("new-class").querySelectorAll("input,select").forEach((input) => input.disabled = el("new-class").hidden);
    };
  }
  showAthletes();
  el("add").onclick = () => {
    const row = document.createElement("div");
    row.className = "exercise session-exercise";
    row.innerHTML = `<label>Ejercicio<select name="exerciseId" required>${choices(data.exercises, "Selecciona")}</select></label>
      <label>Indicaciones<input name="prescription" placeholder="Ej. 3 × 10 · 15 kg" maxlength="300"></label>
      <button type="button" class="ghost-button">Quitar</button>
      <div class="reference" hidden><label class="check"><input type="checkbox">Usar marca personal</label>
        <label hidden><span></span><input type="number" min="1" max="100" step="0.1" name="percent" placeholder="70" disabled required></label>
      </div>`;
    const exercise = row.querySelector("select");
    const ref = row.querySelector(".reference");
    const toggle = ref.querySelector("input[type=checkbox]");
    const percent = ref.querySelector("[name=percent]");
    toggle.onchange = () => {
      percent.disabled = !toggle.checked;
      percent.closest("label").hidden = !toggle.checked;
      if (!toggle.checked) percent.value = "";
    };
    exercise.onchange = () => {
      const selected = data.exercises.find(e => String(e.id) === exercise.value);
      const test = groups.get(groupSelect.value)?.sport === "HYROX" && hyrox.referenceFor(selected?.name);
      ref.hidden = !test;
      toggle.checked = false;
      toggle.onchange();
      row.dataset.reference = test?.key || "";
      if (test) ref.querySelector("span").textContent = "% de " + (test.divisor ? "velocidad" : test.unit === "kg" ? "carga" : "potencia") + " · " + test.title;
    };
    row.querySelector("button").onclick = () => row.remove();
    el("exercises").append(row);
  };
  el("add").click();
  form.onsubmit = (event) => {
    const values = new FormData(form);
    const body = Object.fromEntries(values);
    const group = groups.get(groupSelect.value);
    if (!group) return event.preventDefault();
    body.coachId = group.coachId;
    body.sport = group.sport;
    delete body.group;
    body.athleteIds = values.getAll("athleteIds");
    if (!body.athleteIds.length) {
      event.preventDefault();
      return message("Selecciona al menos un atleta habilitado.", true);
    }
    body.items = body.programId ? [] : [...el("exercises").children].map(row => {
      const percent = row.querySelector("[name=percent]");
      return { exerciseId: row.querySelector("select").value, prescription: row.querySelector("[name=prescription]").value,
        reference: percent.disabled ? "" : row.dataset.reference, percent: percent.disabled ? "" : percent.value };
    });
    submit(event, "sports/sessions", "POST", body, "Sesión publicada.");
  };
}

function mark(item) {
  if (item.skipped) return "No realizado";
  return [item.weight && item.weight + " kg", item.time, item.reps != null && item.reps + " rep."].filter(Boolean).join(" · ") || "Sin marca";
}

function exercise(item, editable) {
  const previous = item.previous ? `<p class="previous">Última marca · ${day(item.previous.date)}: ${safe(mark(item.previous))}</p>` : "";
  return `<section class="exercise" data-item="${item.id}">
    <h3>${safe(item.name)}</h3>
    ${item.target ? `<p class="feedback"><strong>Tu objetivo: ${safe(item.target.value)}</strong> · ${safe(item.target.percent)} % de ${safe(item.target.title)}</p>` : ""}
    <p>${safe([item.plan, item.repsPlan, item.weightPlan, item.hint].filter(Boolean).join(" · "))}</p>
    ${previous}
    ${editable ? `<label class="check"><input type="checkbox" name="skipped" ${item.skipped ? "checked" : ""}>No realizado</label>
      <div class="fields results">
        <label>Peso (kg)<input name="weight" inputmode="decimal" maxlength="40" value="${safe(item.weight)}"></label>
        <label>Tiempo<input name="time" maxlength="40" placeholder="mm:ss" value="${safe(item.time)}"></label>
        <label>Repeticiones<input type="number" min="0" max="100000" step="1" name="reps" value="${safe(item.reps)}"></label>
      </div>
      <label>Notas<textarea name="notes" rows="2" maxlength="1000">${safe(item.notes)}</textarea></label>`
      : `<p><strong>${safe(mark(item))}</strong> ${safe(item.notes)}</p>`}
    </section>`;
}

function filterSessions() {
  const filter = el("discipline").value;
  const search = el("search").value.trim().toLowerCase();
  let visible = 0;
  data.sessions.forEach((s, i) => {
    const history = !s.active || s.status === "approved" || (data.user.role === "atleta" && s.status === "submitted");
    const match = (tab === "history") === history && (!filter || filter === s.sport)
      && [s.title, s.athlete, ...s.items.map((i) => i.name)].join(" ").toLowerCase().includes(search);
    el("sessions").children[i].hidden = !match;
    if (match) visible++;
  });
  el("empty").hidden = visible > 0;
}

function renderSessions() {
  const athlete = data.user.role === "atleta";
  el("sessions").innerHTML = data.sessions.map((s) => {
    const ready = s.active && s.date <= today();
    const editable = athlete && ready && ["draft", "returned"].includes(s.status);
    const review = !athlete && ready && s.status === "submitted";
    return `<details><summary>${safe(s.title)}
      <small>${day(s.date)} · ${safe(s.sport)} · ${safe(athlete ? s.coach : s.athlete)} · ${!s.active ? "Inactiva" : !ready ? "Programada" : labels[s.status]}</small>
      </summary><form data-session="${s.id}">
      ${s.instructions ? `<p>${safe(s.instructions)}</p>` : ""}
      ${s.feedback ? `<p class="feedback">Entrenador: ${safe(s.feedback)}</p>` : ""}
      ${s.items.map((i) => exercise(i, editable)).join("")}
      ${editable ? `<label>Notas de la sesión<textarea name="general" maxlength="1000">${safe(s.notes)}</textarea></label>
        <div class="actions"><button class="ghost-button" value="draft">Guardar borrador</button>
        <button class="primary-button" value="submitted">Enviar al entrenador</button></div>` : `<p>${safe(s.notes)}</p>`}
      ${review ? `<label>Comentario del entrenador<textarea name="feedback" maxlength="1000"></textarea></label>
        <div class="actions"><button class="primary-button" value="approved">Aprobar</button>
        <button class="ghost-button" value="returned">Pedir corrección</button></div>` : ""}
      </form></details>`;
  }).join("") + '<p id="empty" class="empty-state">No hay sesiones para esta selección.</p>';
  filterSessions();
  for (const form of el("sessions").querySelectorAll("form")) {
    const row = data.sessions.find((s) => String(s.id) === form.dataset.session);
    for (const checkbox of form.querySelectorAll('[name="skipped"]')) {
      const toggle = () => checkbox.closest("section").querySelectorAll(".results input").forEach((input) => input.disabled = checkbox.checked);
      checkbox.onchange = toggle;
      toggle();
    }
    form.onsubmit = (event) => {
      const status = event.submitter?.value;
      const body = { revision: row.revision, status };
      if (athlete) {
        body.notes = form.general.value;
        body.items = [...form.querySelectorAll("[data-item]")].map((item) => {
          const value = (key) => item.querySelector(`[name="${key}"]`).value;
          return { id: item.dataset.item, skipped: item.querySelector('[name="skipped"]').checked,
            weight: value("weight"), time: value("time"), reps: value("reps"), notes: value("notes") };
        });
      } else body.feedback = form.feedback.value;
      submit(event, "sports/sessions/" + row.id, "PUT", body, "Registro actualizado.");
    };
  }
}

function assessmentMark(test, entry) {
  if (!entry?.value) return "Sin registrar";
  const value = test.divisor ? entry.value + " · " + hyrox.pace(test, entry.value) : entry.value + " " + test.unit;
  return safe(value + (entry.load ? " · " + entry.load + " kg" : ""));
}

function renderAssessments() {
  const root = el("assessments");
  const athlete = data.user.role === "atleta";
  const groups = data.assessments || [];
  const blocked = athlete && groups.some(g => !g.history.length);
  el("sessions").hidden = blocked;
  document.querySelector("nav").hidden = blocked;
  root.innerHTML = groups.map(group => {
    const { current, history } = group;
    const editable = athlete && current?.status !== "submitted";
    const review = !athlete && current?.status === "submitted";
    const title = history.length ? "Evaluación HYROX" : "Evaluación inicial HYROX";
    const marks = current?.marks || {};
    const done = hyrox.tests.filter(t => marks[t.key]?.value && (!t.load || marks[t.key].load)).length;
    const state = current ? labels[current.status] + " · " + done + "/11" : history.length ? "Aprobada" : "Pendiente";
    const form = current || athlete ? `<form data-assessment="${group.athleteId}">
      ${current?.feedback ? `<p class="feedback">Entrenador: ${safe(current.feedback)}</p>` : ""}
      ${hyrox.tests.map((t,i) => `<section class="exercise" data-test="${t.key}">
        <h3>${i + 1}. ${t.title}</h3>
        ${editable ? `<div class="fields">
          <label>${t.label}<input name="value" inputmode="${t.divisor ? "text" : "decimal"}" maxlength="12"
            placeholder="${t.divisor ? "mm:ss o hh:mm:ss" : "0"}" value="${safe(marks[t.key]?.value)}"></label>
          ${t.load ? `<label>${t.load}<input name="load" inputmode="decimal" maxlength="12" value="${safe(marks[t.key]?.load)}"></label>` : ""}
        </div><p class="previous" aria-live="polite">${hyrox.pace(t, marks[t.key]?.value)}</p>` :
          `<p>${assessmentMark(t, marks[t.key])}</p>`}
      </section>`).join("")}
      ${editable ? `<div class="actions"><button class="ghost-button" value="draft">Guardar borrador</button>
        <button class="primary-button" value="submitted">Enviar evaluación</button></div>` : ""}
      ${review ? `<label>Comentario<textarea name="feedback" maxlength="1000"></textarea></label>
        <div class="actions"><button class="primary-button" value="approved">Aprobar evaluación</button>
        <button class="ghost-button" value="returned">Pedir corrección</button></div>` : ""}
    </form>` : "";
    return `<details ${blocked || review ? "open" : ""}><summary>${title} · ${safe(group.athlete)}
      <small>${state}</small></summary>
      ${!history.length ? "<p>Completa las 11 pruebas y envíalas a revisión. La aprobación habilita tus entrenamientos HYROX.</p>" : ""}
      ${history.map((record, i) => `<details><summary>${i === history.length - 1 ? "Marca inicial" : i === 0 ? "Última marca" : "Evaluación"}
        · ${new Date(record.approvedAt).toLocaleDateString("es-CO", {timeZone:"America/Bogota"})}</summary>
        ${hyrox.tests.map(t => `<p><strong>${t.title}:</strong> ${assessmentMark(t, record.marks[t.key])}
          ${i === 0 && history.length > 1 ? " · Inicial: " + assessmentMark(t, history.at(-1).marks[t.key]) : ""}</p>`).join("")}
        ${record.feedback ? `<p class="feedback">${safe(record.feedback)}</p>` : ""}
      </details>`).join("")}
      ${history.length && !current && athlete ? `<details><summary>Registrar nueva evaluación</summary>${form}</details>` : form}
    </details>`;
  }).join("");
  for (const form of root.querySelectorAll("form")) {
    const group = groups.find(g => String(g.athleteId) === form.dataset.assessment);
    for (const section of form.querySelectorAll("[data-test]")) {
      const test = hyrox.tests.find(t => t.key === section.dataset.test);
      const input = section.querySelector("input[name=value]");
      if (input && test.divisor) input.oninput = () => {
        section.querySelector(".previous").textContent = hyrox.pace(test, input.value);
      };
    }
    form.onsubmit = event => {
      const body = { id: group.current?.id, revision: group.current?.revision || 0, status: event.submitter.value };
      if (athlete) {
        body.marks = Object.fromEntries([...form.querySelectorAll("[data-test]")].map(section => [
          section.dataset.test, { value: section.querySelector("input[name=value]").value,
            load: section.querySelector("input[name=load]")?.value },
        ]));
      } else body.feedback = form.elements.namedItem("feedback").value;
      submit(event, "sports/assessments/" + group.athleteId, "PUT", body, "Evaluación guardada.");
    };
  }
}

async function load() {
  data = await request("sports/dashboard");
  el("name").textContent = data.user.fullName || data.user.username;
  el("profile").textContent = data.user.roleLabel;
  el("admin-link").hidden = data.user.role !== "administrador";
  personalLink.hidden = !data.canSwitch;
  el("title").textContent = data.user.role === "atleta" ? "Mis entrenamientos" : "Sesiones del equipo";
  if (data.user.role !== "atleta") management();
  renderAssessments();
  renderSessions();
}

async function submit(event, path, method, body, success) {
  event.preventDefault();
  if (busy) return;
  busy = true;
  try {
    await request(path, method, body);
    await load();
    message(success);
  } catch (err) {
    if (data?.user.role === "atleta" && [403, 503].includes(err.status)) {
      el("sessions").replaceChildren();
      el("assessments").replaceChildren();
      data = null;
    }
    message(err.message, true);
  } finally { busy = false; }
  el("message").scrollIntoView({ block: "nearest" });
}
document.querySelectorAll("[data-tab]").forEach((button) => {
  button.onclick = () => {
    if (!data) return;
    tab = button.dataset.tab;
    document.querySelectorAll("[data-tab]").forEach((item) => item.setAttribute("aria-pressed", item === button));
    filterSessions();
  };
});
el("search").oninput = el("discipline").onchange = () => { if (data) filterSessions(); };
el("logout").onclick = async () => {
  try { await request("auth/logout", "POST"); location.replace("./"); }
  catch (err) { message(err.message, true); }
};
load().then(() => message("")).catch((err) => message(err.message, true));
