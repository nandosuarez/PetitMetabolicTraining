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
    <details><summary>Asignar clase</summary>
      <p>Elige una clase guardada en Programación. Solo aparecen las de la disciplina del grupo que aún no se han asignado.</p>
      <form id="publish">
        <label>Grupo<select name="group" required></select></label>
        <div id="group-info" aria-live="polite"></div>
        <div id="session-setup" hidden>
          <label>Clase de Programación<select name="programId" required></select></label>
          <div id="exercises"></div>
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
    const classes = data.classes.filter(c => c.sport === group?.sport);
    form.programId.innerHTML = choices(classes.map(c => ({ ...c, name: day(c.date) + " · " + c.title })),
      classes.length ? "Selecciona una clase" : "No hay clases pendientes para este grupo");
    form.programId.onchange();
  }
  groupSelect.onchange = showAthletes;
  form.programId.onchange = () => {
    const selected = data.classes.find(c => String(c.id) === form.programId.value);
    el("exercises").innerHTML = (selected?.items || []).map((item, index, items) => {
      const test = selected.sport === "HYROX" && hyrox.referenceFor(item.name);
      return `${blockTitle(item, items[index - 1])}<div class="exercise">
        <span>${safe(item.plan)}</span>
        ${lineInstructions(item)}
        ${item.sportPlan?.mode ? `<p class="previous">${safe(hyrox.goal(test, item.sportPlan))}</p>` :
        test && !item.sportPlan?.phase ? `<label>% de ${test.divisor ? "velocidad" : test.unit === "kg" ? "carga" : "potencia"} · ${safe(test.title)}
          <input type="number" min="0.1" max="100" step="0.1" data-percent="${safe(item.id)}" placeholder="Opcional"></label>` : ""}
      </div>`;
    }).join("");
  };
  showAthletes();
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
    body.percentages = Object.fromEntries([...el("exercises").querySelectorAll("[data-percent]")]
      .filter(input => input.value).map(input => [input.dataset.percent, input.value]));
    submit(event, "sports/sessions", "POST", body, "Sesión publicada.");
  };
}

function mark(item) {
  if (item.skipped) return "No realizado";
  return [item.weight && item.weight + " kg", item.time, item.reps != null && item.reps + " rep."].filter(Boolean).join(" · ") || "Sin marca";
}

function blockTitle(item, previous) {
  return item.block && item.block !== "Workout" && item.block !== previous?.block
    ? `<h2 class="block-title">${safe(item.block)}</h2>` : "";
}

function lineInstructions(item) {
  const plan = item.sportPlan || {};
  const text = [plan.phase, plan.optional ? "Opcional" : "", plan.rest ? "Descanso: " + plan.rest : "", item.hint]
    .filter(Boolean).join(" · ");
  return text ? `<p>${safe(text)}</p>` : "";
}

function exercise(item, editable) {
  const previous = item.previous ? `<p class="previous">Última marca · ${day(item.previous.date)}: ${safe(mark(item.previous))}</p>` : "";
  return `<section class="exercise" data-item="${item.id}">
    <h3>${safe(item.name)}</h3>
    ${item.target ? `<p class="feedback"><strong>Tu objetivo: ${safe(item.target.value)}</strong> · ${safe(item.target.label || item.target.percent + " % de " + item.target.title)}</p>` : ""}
    <p>${safe(item.plan || [item.repsPlan, item.weightPlan].filter(Boolean).join(" · "))}</p>
    ${lineInstructions(item)}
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
      ${s.items.map((i, index) => blockTitle(i, s.items[index - 1]) + exercise(i, editable)).join("")}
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

function assessmentProgress(marks) {
  return hyrox.tests.filter(t => marks[t.key]?.value && (!t.load || marks[t.key].load)).length;
}

function assessmentTest(test, index, marks) {
  const entry = marks[test.key];
  return `<details class="exercise assessment-test" name="hyrox-tests" data-test="${test.key}">
    <summary>${index + 1}. ${test.title}<small>${assessmentMark(test, entry)}</small></summary>
    <div class="fields">
      <label>${test.label}<input name="value" inputmode="${test.divisor ? "text" : "decimal"}" maxlength="12"
        placeholder="${test.divisor ? "mm:ss o hh:mm:ss" : "0"}" value="${safe(entry?.value)}"></label>
      ${test.load ? `<label>${test.load}<input name="load" inputmode="decimal" maxlength="12" value="${safe(entry?.load)}"></label>` : ""}
    </div>
    <p class="previous" aria-live="polite">${hyrox.pace(test, entry?.value)}</p>
    <button type="submit" class="primary-button" value="draft">Guardar prueba</button>
    <p class="test-feedback" role="status"></p>
  </details>`;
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
    const done = assessmentProgress(marks);
    const state = current ? labels[current.status] + " · " + done + "/11" : history.length ? "Aprobada" : "Pendiente · 0/11";
    const form = current || athlete ? `<form data-assessment="${group.athleteId}">
      ${current?.feedback ? `<p class="feedback">Entrenador: ${safe(current.feedback)}</p>` : ""}
      ${editable ? `<p>Abre una prueba y guarda tu marca. Puedes continuar otro día.</p>
        <strong class="progress" aria-live="polite">${done} de 11 pruebas guardadas</strong>
        ${hyrox.tests.map((t,i) => assessmentTest(t, i, marks)).join("")}
        <button class="primary-button" value="submitted" ${done < hyrox.tests.length ? "disabled" : ""}>Enviar evaluación</button>` :
        hyrox.tests.map((t,i) => `<section class="exercise" data-test="${t.key}">
          <h3>${i + 1}. ${t.title}</h3><p>${assessmentMark(t, marks[t.key])}</p>
        </section>`).join("")}
      ${review ? `<label>Comentario<textarea name="feedback" maxlength="1000"></textarea></label>
        <div class="actions"><button class="primary-button" value="approved">Aprobar evaluación</button>
        <button class="ghost-button" value="returned">Pedir corrección</button></div>` : ""}
    </form>` : "";
    return `<details ${blocked || review ? "open" : ""}><summary>${title} · ${safe(group.athlete)}
      <small class="assessment-state">${state}</small></summary>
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
      if (!input) continue;
      section.oninput = () => {
        if (test.divisor) section.querySelector(".previous").textContent = hyrox.pace(test, input.value);
        section.querySelector(".test-feedback").textContent = "Cambios sin guardar";
        section.dataset.dirty = "true";
        form.querySelector('[value="submitted"]').disabled = true;
      };
      section.onkeydown = event => {
        if (event.key !== "Enter" || event.target.tagName !== "INPUT") return;
        event.preventDefault();
        section.querySelector("button").click();
      };
    }
    form.onsubmit = event => {
      const body = { id: group.current?.id, revision: group.current?.revision || 0, status: event.submitter.value };
      if (athlete && body.status === "draft") {
        event.preventDefault();
        return saveTest(form, group, event.submitter.closest("[data-test]"), body);
      }
      if (athlete) body.marks = group.current?.marks;
      else body.feedback = form.elements.namedItem("feedback").value;
      submit(event, "sports/assessments/" + group.athleteId, "PUT", body, "Evaluación guardada.");
    };
  }
}

async function saveTest(form, group, section, body) {
  if (busy) return;
  const key = section.dataset.test;
  const test = hyrox.tests.find(t => t.key === key);
  const feedback = section.querySelector(".test-feedback");
  body.testKey = key;
  body.marks = { [key]: { value: section.querySelector("[name=value]").value,
    load: section.querySelector("[name=load]")?.value } };
  busy = true;
  form.inert = true;
  feedback.textContent = "Guardando...";
  try {
    group.current = await request("sports/assessments/" + group.athleteId, "PUT", body);
    const marks = group.current.marks;
    const done = assessmentProgress(marks);
    delete section.dataset.dirty;
    section.querySelector("small").innerHTML = assessmentMark(test, marks[key]);
    feedback.textContent = "Prueba guardada.";
    form.querySelector(".progress").textContent = done + " de 11 pruebas guardadas";
    form.closest("details").querySelector(".assessment-state")?.replaceChildren("Borrador · " + done + "/11");
    form.querySelector('[value="submitted"]').disabled = done < hyrox.tests.length || !!form.querySelector("[data-dirty]");
  } catch (err) {
    feedback.textContent = err.message;
    if ([403, 503].includes(err.status)) {
      el("sessions").replaceChildren();
      el("assessments").replaceChildren();
      data = null;
      message(err.message, true);
    }
  } finally {
    busy = false;
    form.inert = false;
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
