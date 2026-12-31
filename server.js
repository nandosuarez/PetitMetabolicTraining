require("dotenv").config();

const express = require("express");
const { sportsRouter, sportsOnly } = require("./server/sports");
const hyroxPlan = require("./hyrox");
const path = require("path");
const officeCrypto = require("officecrypto-tool");
const XLSX = require("xlsx");
const { query, withClient, checkConnection } = require("./server/db");
const { adjustCash, withLockedCash, adjustStock, listActivePaymentMethodsFromClient,
  calculatePaymentBoxBalancesFromClient, submitClosure, reviewClosure } = require("./server/adjustments");
const { lockActiveMovement, voidMovement, voidTransfer, revertMovementInventoryLink } = require("./server/voids");
const {
  fetchWodBusterPayments,
  getWodBusterConfigStatus,
} = require("./server/wodbuster");
const {
  clearSessionCookie,
  countActiveAdminUsers,
  createAppUser,
  createSession,
  deleteSession,
  deleteSessionsForUser,
  findUserByUsername,
  getSessionTokenFromRequest,
  getSessionUserFromToken,
  getUserAuthById,
  getUserById,
  listAppUsers,
  normalizeRole,
  roleLabel,
  setAppUserPassword,
  setAppUserActiveStatus,
  setSessionCookie,
  setTemporaryAppUserPassword,
  upsertAppUser,
  verifyPassword,
} = require("./server/auth");
const {
  createFinancialAnalysisWorkbook,
  normalizeFinancialAnalysisFilters,
  readFinancialAnalysis,
} = require("./server/financial-analysis");

const app = express();
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "0.0.0.0";
const rootDir = __dirname;

const monthNames = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

const catalogGroups = new Set([
  "gimnasioCategorias",
  "restauranteCategorias",
  "tipos",
  "mediosPago",
  "estadosPago",
]);

const protectedCatalogGroups = new Set([
  "tipos",
  "estadosPago",
]);

const DECEMBER_PROMOTION_CODE = "diciembre-2026-66000";

const programmingExerciseFamilies = new Set([
  "multiarticular_tren_inferior",
  "multiarticular_tren_superior",
  "aislado_por_musculo",
  "hyrox_oficial",
  "potencia_explosividad",
]);

app.use(express.json({ limit: "25mb" }));
app.use(express.static(rootDir));

app.get("/api/health", asyncHandler(async (_req, res) => {
  const result = await checkConnection();
  res.json({
    ok: true,
    now: result.now,
  });
}));

app.get("/api/auth/session", asyncHandler(async (req, res) => {
  const user = await readCurrentUser(req);

  if (!user) {
    return res.status(200).json({
      authenticated: false,
    });
  }

  res.json({
    authenticated: true,
    user: withRoleLabel(user),
  });
}));

app.post("/api/auth/login", asyncHandler(async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const userRow = await findUserByUsername(username);

  if (!userRow || !userRow.is_active || !verifyPassword(password, userRow)) {
    return res.status(401).json({
      error: "Usuario o contraseña incorrectos.",
    });
  }

  const session = await createSession(userRow.id);
  setSessionCookie(res, session.token, session.expiresAt);

  res.json({
    authenticated: true,
    user: withRoleLabel({
      id: Number(userRow.id),
      username: userRow.username,
      fullName: userRow.full_name || "",
      role: userRow.role,
      mustChangePassword: Boolean(userRow.must_change_password),
      isActive: userRow.is_active,
    }),
  });
}));

app.post("/api/auth/logout", asyncHandler(async (req, res) => {
  const token = getSessionTokenFromRequest(req);

  if (token) {
    await deleteSession(token);
  }

  clearSessionCookie(res);
  res.status(204).send();
}));

app.use("/api", asyncHandler(async (req, res, next) => {
  if (
    req.path === "/health" ||
    req.path === "/auth/session" ||
    req.path === "/auth/login" ||
    req.path === "/auth/logout"
  ) {
    return next();
  }

  const user = await readCurrentUser(req);

  if (!user) {
    clearSessionCookie(res);
    return res.status(401).json({
      error: "Debes iniciar sesión para continuar.",
    });
  }

  req.authUser = user;

  if (
    user.mustChangePassword &&
    req.path !== "/auth/change-password"
  ) {
    return res.status(403).json({
      error:
        "Debes cambiar tu contraseña temporal antes de continuar en la plataforma.",
      mustChangePassword: true,
    });
  }

  if (user.role === "programador" && !programmerAccess(req.method, req.path)) {
    return res.status(403).json({ error: "Este perfil solo tiene acceso a clases y biblioteca de ejercicios." });
  }
  if (sportsOnly(user) && req.path !== "/auth/change-password" && !req.path.startsWith("/sports/")) {
    return res.status(403).json({ error: "Este perfil solo tiene acceso al portal deportivo." });
  }
  next();
}));

app.use("/api/sports", sportsRouter());

app.post("/api/auth/change-password", asyncHandler(async (req, res) => {
  const currentPassword = String(req.body.currentPassword || "");
  const newPassword = String(req.body.newPassword || "");
  const cleanCurrentUserId = Number(req.authUser?.id || 0);

  if (!cleanCurrentUserId) {
    return res.status(401).json({
      error: "Debes iniciar sesión para actualizar tu contraseña.",
    });
  }

  if (!currentPassword) {
    return res.status(400).json({
      error: "Debes escribir la contraseña actual o temporal.",
    });
  }

  if (newPassword.length < 10) {
    return res.status(400).json({
      error: "La nueva contraseña debe tener al menos 10 caracteres.",
    });
  }

  const userRow = await getUserAuthById(cleanCurrentUserId);
  if (!userRow || !userRow.is_active) {
    return res.status(404).json({
      error: "Usuario no encontrado o inactivo.",
    });
  }

  if (!verifyPassword(currentPassword, userRow)) {
    return res.status(400).json({
      error: "La contraseña actual o temporal no coincide.",
    });
  }

  if (verifyPassword(newPassword, userRow)) {
    return res.status(400).json({
      error: "La nueva contraseña debe ser diferente a la actual.",
    });
  }

  const updatedUser = await setAppUserPassword(cleanCurrentUserId, newPassword, {
    mustChangePassword: false,
  });

  res.json({
    authenticated: true,
    user: withRoleLabel(updatedUser),
  });
}));

app.get("/api/users", requireAdmin, asyncHandler(async (_req, res) => {
  const users = await listAppUsers();
  res.json({
    users: users.map(withRoleLabel),
  });
}));

app.post("/api/users", requireAdmin, asyncHandler(async (req, res) => {
  const payload = normalizeUserPayload(req.body);
  validateUserCreationPayload(payload);
  if (sportsOnly(payload)) throw httpError(400, "Crea las cuentas deportivas en el portal de deportes.");

  const user = await createAppUser({
    ...payload,
    mustChangePassword: true,
  });
  res.status(201).json(withRoleLabel(user));
}));

app.patch(
  "/api/users/:id/status",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const targetUserId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      return res.status(400).json({ error: "Usuario invalido." });
    }

    const targetUser = await getUserById(targetUserId);
    if (!targetUser) {
      return res.status(404).json({ error: "Usuario no encontrado." });
    }

    if (!isActive) {
      if (Number(req.authUser.id) === targetUserId) {
        return res.status(400).json({
          error: "No puedes inactivar tu propio usuario.",
        });
      }

      if (targetUser.role === "administrador") {
        const activeAdmins = await countActiveAdminUsers();
        if (activeAdmins <= 1) {
          return res.status(400).json({
            error:
              "Debe existir al menos un administrador activo en el sistema.",
          });
        }
      }
    }

    const updatedUser = await setAppUserActiveStatus(targetUserId, isActive);

    if (!updatedUser) {
      return res.status(404).json({ error: "Usuario no encontrado." });
    }

    if (!isActive) {
      await deleteSessionsForUser(targetUserId);
    }

    res.json(withRoleLabel(updatedUser));
  })
);

app.post(
  "/api/users/:id/temporary-password",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const targetUserId = Number(req.params.id);
    const temporaryPassword = String(req.body.temporaryPassword || "");

    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      return res.status(400).json({ error: "Usuario invalido." });
    }

    if (temporaryPassword.length < 10) {
      return res.status(400).json({
        error: "La contraseña temporal debe tener al menos 10 caracteres.",
      });
    }

    const targetUser = await getUserById(targetUserId);
    if (!targetUser) {
      return res.status(404).json({ error: "Usuario no encontrado." });
    }

    const updatedUser = await setTemporaryAppUserPassword(
      targetUserId,
      temporaryPassword
    );

    await deleteSessionsForUser(targetUserId);

    res.json(withRoleLabel(updatedUser));
  })
);

app.post(
  "/api/user-activities",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const payload = normalizeUserActivityPayload(req.body);
    validateUserActivityPayload(payload);

    const assignedUser = await getUserById(payload.assignedToUserId);
    if (!assignedUser || !assignedUser.isActive || assignedUser.role === "programador") {
      return res.status(400).json({
        error: "Selecciona un usuario activo para asignar la actividad.",
      });
    }

    const result = await query(
      `
        insert into user_activities (
          title,
          description,
          assigned_to_user_id,
          assigned_by_user_id,
          due_date,
          priority,
          status,
          result_notes
        )
        values ($1, $2, $3, $4, $5, $6, 'Pendiente', '')
        returning id
      `,
      [
        payload.title,
        payload.description,
        payload.assignedToUserId,
        Number(req.authUser.id),
        payload.dueDate || null,
        payload.priority,
      ]
    );

    const activity = await readUserActivityById(result.rows[0].id);
    res.status(201).json(mapUserActivityRow(activity));
  })
);

app.patch(
  "/api/user-activities/:id",
  asyncHandler(async (req, res) => {
    const activityId = Number(req.params.id);
    if (!Number.isInteger(activityId) || activityId <= 0) {
      return res.status(400).json({ error: "Actividad invalida." });
    }

    const currentActivity = await readUserActivityById(activityId);
    if (!currentActivity) {
      return res.status(404).json({ error: "Actividad no encontrada." });
    }

    const isAdmin = req.authUser?.role === "administrador";
    const isAssignee =
      Number(currentActivity.assigned_to_user_id) === Number(req.authUser?.id);
    if (!isAdmin && !isAssignee) {
      return res.status(403).json({
        error: "Solo puedes gestionar actividades asignadas a tu usuario.",
      });
    }

    const payload = normalizeUserActivityUpdatePayload(req.body, {
      allowAssignmentFields: isAdmin,
    });
    validateUserActivityUpdatePayload(payload);

    if (isAdmin && payload.assignedToUserId) {
      const assignedUser = await getUserById(payload.assignedToUserId);
      if (!assignedUser || !assignedUser.isActive) {
        return res.status(400).json({
          error: "Selecciona un usuario activo para reasignar la actividad.",
        });
      }
    }

    const result = await query(
      `
        update user_activities
        set
          title = coalesce($2, title),
          description = coalesce($3, description),
          assigned_to_user_id = coalesce($4, assigned_to_user_id),
          due_date = $5,
          priority = coalesce($6, priority),
          status = coalesce($7, status),
          result_notes = coalesce($8, result_notes),
          completed_at = case
            when coalesce($7, status) = 'Completada'
              and completed_at is null then now()
            when coalesce($7, status) <> 'Completada' then null
            else completed_at
          end,
          updated_at = now()
        where id = $1
        returning id
      `,
      [
        activityId,
        payload.title,
        payload.description,
        payload.assignedToUserId || null,
        payload.dueDateWasProvided ? payload.dueDate || null : currentActivity.due_date,
        payload.priority,
        payload.status,
        payload.resultNotes,
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Actividad no encontrada." });
    }

    const activity = await readUserActivityById(activityId);
    res.json(mapUserActivityRow(activity));
  })
);

app.get("/api/clients", asyncHandler(async (_req, res) => {
  const clients = await listClients();
  res.json({
    clients,
  });
}));

app.post("/api/clients", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const payload = normalizeClientPayload(req.body);
  validateClientPayload(payload);

  const existingClient = await findClientByName(payload.fullName);
  if (existingClient) {
    return res.status(409).json({
      error: "Ya existe un cliente registrado con ese nombre.",
    });
  }

  const result = await query(
    `
      insert into clients (
        full_name,
        alias,
        document_number,
        phone,
        email,
        notes,
        is_client,
        is_supplier,
        is_active
      )
      values ($1, $2, $3, $4, $5, $6, $7, $8, true)
      returning *
    `,
    [
      payload.fullName,
      payload.alias,
      payload.documentNumber,
      payload.phone,
      payload.email,
      payload.notes,
      payload.isClient,
      payload.isSupplier,
    ]
  );

  res.status(201).json(mapClientRow(result.rows[0]));
}));

app.put("/api/clients/:id", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const clientId = Number(req.params.id);
  const payload = normalizeClientPayload(req.body);
  validateClientPayload(payload);

  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: "Cliente invalido." });
  }

  const existingClient = await findClientByName(payload.fullName, {
    excludeId: clientId,
  });
  if (existingClient) {
    return res.status(409).json({
      error: "Ya existe un cliente registrado con ese nombre.",
    });
  }

  const updatedClient = await withClient(async (client) => {
    await client.query("begin");

    try {
      const currentResult = await client.query(
        `
          select *
          from clients
          where id = $1
          limit 1
        `,
        [clientId]
      );

      if (!currentResult.rows.length) {
        throw httpError(404, "Cliente no encontrado.");
      }

      const currentClient = currentResult.rows[0];
      const result = await client.query(
        `
          update clients
          set
            full_name = $2,
            alias = $3,
            document_number = $4,
            phone = $5,
            email = $6,
            notes = $7,
            is_client = $8,
            is_supplier = $9,
            updated_at = now()
          where id = $1
          returning *
        `,
        [
          clientId,
          payload.fullName,
          payload.alias,
          payload.documentNumber,
          payload.phone,
          payload.email,
          payload.notes,
          payload.isClient,
          payload.isSupplier,
        ]
      );

      await syncClientNameRename(client, currentClient.full_name, payload.fullName);
      await client.query("commit");
      return result.rows[0];
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });

  res.json(mapClientRow(updatedClient));
}));

app.patch(
  "/api/clients/:id/status",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const clientId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ error: "Cliente invalido." });
    }

    const result = await query(
      `
        update clients
        set
          is_active = $2,
          updated_at = now()
        where id = $1
        returning *
      `,
      [clientId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Cliente no encontrado." });
    }

    res.json(mapClientRow(result.rows[0]));
  })
);

app.get(
  "/api/promotions/december-2026",
  requireOperationalWriteAccess,
  asyncHandler(async (_req, res) => {
    res.json(await readDecemberPromotion());
  })
);

app.post(
  "/api/promotions/december-2026/registrations",
  requireOperationalWriteAccess,
  asyncHandler(async (req, res) => {
    const payload = normalizePromotionRegistrationPayload(req.body);
    validatePromotionRegistrationPayload(payload);

    let registrationId = 0;
    try {
      registrationId = await withClient(async (client) => {
        await client.query("begin");

        try {
          const campaignResult = await client.query(
            `
              select *
              from promotion_campaigns
              where code = $1
              limit 1
              for update
            `,
            [DECEMBER_PROMOTION_CODE]
          );
          const campaign = campaignResult.rows[0];
          if (!campaign || !campaign.is_active) {
            throw httpError(400, "La promoción de diciembre no está disponible.");
          }

          const clientResult = await client.query(
            `
              select *
              from clients
              where id = $1
                and is_active = true
                and is_client = true
              limit 1
            `,
            [payload.clientId]
          );
          const selectedClient = clientResult.rows[0];
          if (!selectedClient) {
            throw httpError(400, "Selecciona un cliente activo para reservar el cupo.");
          }

          const paymentMethodResult = await client.query(
            `
              select 1
              from catalog_items
              where group_name = 'mediosPago'
                and value = $1
                and is_active = true
              limit 1
            `,
            [payload.paymentMethod]
          );
          if (!paymentMethodResult.rows.length) {
            throw httpError(400, "Selecciona una caja o medio de pago activo.");
          }

          const existingResult = await client.query(
            `
              select id
              from promotion_registrations
              where campaign_id = $1
                and client_id = $2
              limit 1
            `,
            [campaign.id, payload.clientId]
          );
          if (existingResult.rows.length) {
            throw httpError(409, "Este cliente ya tiene un cupo registrado en la promoción.");
          }

          const capacityResult = await client.query(
            `
              select count(*)::integer as registered_count
              from promotion_registrations
              where campaign_id = $1
            `,
            [campaign.id]
          );
          if (
            Number(capacityResult.rows[0]?.registered_count || 0) >=
            Number(campaign.capacity || 0)
          ) {
            throw httpError(409, "Los 100 cupos de la promoción ya fueron registrados.");
          }

          const [year, monthNumber] = payload.paymentDate.split("-").map(Number);
          const movementResult = await client.query(
            `
              insert into movements (
                business_line,
                movement_date,
                movement_type,
                category,
                business_product_id,
                client_name,
                description,
                payment_status,
                payment_method,
                total_amount,
                paid_amount,
                balance_due,
                cash_flow,
                inventory_product_id,
                inventory_quantity,
                inventory_effect,
                year,
                month_number,
                month_name,
                notes,
                source_system,
                registered_by_user_id
              )
              values (
                'Gimnasio', $1, 'Ingreso', 'Promoción diciembre', null,
                $2, $3, 'Pagado', $4, $5, $5, 0, $5,
                null, 0, 'ninguno', $6, $7, $8, $9, 'promotion', $10
              )
              returning id
            `,
            [
              payload.paymentDate,
              selectedClient.full_name,
              campaign.name,
              payload.paymentMethod,
              Number(campaign.unit_price),
              year,
              monthNumber,
              monthNames[(monthNumber || 1) - 1] || "",
              [
                `Cupo promoción ${campaign.name}`,
                payload.notes,
              ]
                .filter(Boolean)
                .join(" | "),
              Number(req.authUser.id),
            ]
          );

          const registrationResult = await client.query(
            `
              insert into promotion_registrations (
                campaign_id,
                client_id,
                movement_id,
                payment_date,
                payment_method,
                amount_paid,
                notes,
                registered_by_user_id
              )
              values ($1, $2, $3, $4, $5, $6, $7, $8)
              returning id
            `,
            [
              campaign.id,
              payload.clientId,
              movementResult.rows[0].id,
              payload.paymentDate,
              payload.paymentMethod,
              Number(campaign.unit_price),
              payload.notes,
              Number(req.authUser.id),
            ]
          );

          await client.query("commit");
          return Number(registrationResult.rows[0].id);
        } catch (error) {
          await client.query("rollback");
          throw error;
        }
      });
    } catch (error) {
      if (error?.code === "23505") {
        throw httpError(409, "Este cliente ya tiene un cupo registrado en la promoción.");
      }
      throw error;
    }

    const promotion = await readDecemberPromotion();
    res.status(201).json({
      registration: promotion.registrations.find(
        (item) => Number(item.id) === registrationId
      ),
      campaign: promotion.campaign,
    });
  })
);

app.patch(
  "/api/promotions/december-2026/registrations/:id/activate",
  requireOperationalWriteAccess,
  asyncHandler(async (req, res) => {
    const registrationId = Number(req.params.id);
    if (!Number.isInteger(registrationId) || registrationId <= 0) {
      return res.status(400).json({ error: "Cupo promocional inválido." });
    }

    const activationDate = getCurrentIsoDateInBogota();
    const result = await query(
      `
        update promotion_registrations pr
        set
          status = 'activated',
          activation_date = $2,
          activated_by_user_id = $3,
          activated_at = now(),
          updated_at = now()
        from promotion_campaigns pc
        where pr.id = $1
          and pc.id = pr.campaign_id
          and pc.code = $4
          and pr.status = 'pending_activation'
          and $2::date >= pc.activation_start_date
        returning pr.id
      `,
      [
        registrationId,
        activationDate,
        Number(req.authUser.id),
        DECEMBER_PROMOTION_CODE,
      ]
    );

    if (!result.rows.length) {
      const currentResult = await query(
        `
          select pr.status, pc.activation_start_date
          from promotion_registrations pr
          join promotion_campaigns pc on pc.id = pr.campaign_id
          where pr.id = $1
            and pc.code = $2
          limit 1
        `,
        [registrationId, DECEMBER_PROMOTION_CODE]
      );
      const current = currentResult.rows[0];
      if (!current) {
        return res.status(404).json({ error: "Cupo promocional no encontrado." });
      }
      if (current.status === "activated") {
        return res.status(409).json({ error: "Esta mensualidad ya fue activada." });
      }
      return res.status(400).json({
        error: "Las activaciones estarán disponibles desde el 15 de noviembre de 2026.",
      });
    }

    const promotion = await readDecemberPromotion();
    res.json({
      registration: promotion.registrations.find(
        (item) => Number(item.id) === registrationId
      ),
      campaign: promotion.campaign,
    });
  })
);

app.get("/api/programming/bootstrap", requireProgramEditor, asyncHandler(async (_req, res) => {
  const [programmingMethods, programmingExercises, classPrograms] = await Promise.all([
    listProgrammingMethods(), listProgrammingExercises(), listClassPrograms({ editorOnly: true }),
  ]);
  res.set("Cache-Control", "no-store");
  res.json({ programmingMethods, programmingExercises, classPrograms });
}));

app.post(
  "/api/programming/athletes",
  requireProgrammingAccess,
  asyncHandler(async (req, res) => {
    const payload = normalizeProgrammingAthletePayload(req.body);
    validateProgrammingAthletePayload(payload);
    await assertProgrammingAthleteIdentityAvailable(payload);

    const result = await query(
      `
        insert into athletes (
          full_name,
          document_number,
          birth_date,
          phone,
          email,
          emergency_contact_name,
          emergency_contact_phone,
          medical_notes,
          athlete_notes,
          is_active
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
        returning *
      `,
      [
        payload.fullName,
        payload.documentNumber,
        payload.birthDate || null,
        payload.phone,
        payload.email,
        payload.emergencyContactName,
        payload.emergencyContactPhone,
        payload.medicalNotes,
        payload.athleteNotes,
      ]
    );

    res.status(201).json(mapProgrammingAthleteRow(result.rows[0]));
  })
);

app.put(
  "/api/programming/athletes/:id",
  requireProgrammingAccess,
  asyncHandler(async (req, res) => {
    const athleteId = Number(req.params.id);
    const payload = normalizeProgrammingAthletePayload(req.body);
    validateProgrammingAthletePayload(payload);

    if (!Number.isInteger(athleteId) || athleteId <= 0) {
      return res.status(400).json({ error: "Atleta invalido." });
    }

    await assertProgrammingAthleteIdentityAvailable(payload, {
      excludeId: athleteId,
    });

    const result = await query(
      `
        update athletes
        set
          full_name = $2,
          document_number = $3,
          birth_date = $4,
          phone = $5,
          email = $6,
          emergency_contact_name = $7,
          emergency_contact_phone = $8,
          medical_notes = $9,
          athlete_notes = $10,
          updated_at = now()
        where id = $1
        returning *
      `,
      [
        athleteId,
        payload.fullName,
        payload.documentNumber,
        payload.birthDate || null,
        payload.phone,
        payload.email,
        payload.emergencyContactName,
        payload.emergencyContactPhone,
        payload.medicalNotes,
        payload.athleteNotes,
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Atleta no encontrado." });
    }

    res.json(mapProgrammingAthleteRow(result.rows[0]));
  })
);

app.patch(
  "/api/programming/athletes/:id/active",
  requireProgrammingAccess,
  asyncHandler(async (req, res) => {
    const athleteId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(athleteId) || athleteId <= 0) {
      return res.status(400).json({ error: "Atleta invalido." });
    }

    const result = await query(
      `
        update athletes
        set
          is_active = $2,
          updated_at = now()
        where id = $1
        returning *
      `,
      [athleteId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Atleta no encontrado." });
    }

    res.json(mapProgrammingAthleteRow(result.rows[0]));
  })
);

app.post(
  "/api/programming/exercises",
  requireProgramEditor,
  asyncHandler(async (req, res) => {
    const payload = normalizeProgrammingExercisePayload(req.body);
    validateProgrammingExercisePayload(payload);

    await assertProgrammingExerciseNameAvailable(payload.name);

    const result = await query(
      `
        insert into programming_exercises (
          name,
          family,
          category,
          primary_muscle,
          movement_pattern,
          equipment,
          coaching_notes,
          is_active
        )
        values ($1, $2, $3, $4, $5, $6, $7, true)
        returning *
      `,
      [
        payload.name,
        payload.family,
        payload.category,
        payload.primaryMuscle,
        payload.movementPattern,
        payload.equipment,
        payload.coachingNotes,
      ]
    );

    res.status(201).json(mapProgrammingExerciseRow(result.rows[0]));
  })
);

app.put(
  "/api/programming/exercises/:id",
  requireProgramEditor,
  asyncHandler(async (req, res) => {
    const exerciseId = Number(req.params.id);
    const payload = normalizeProgrammingExercisePayload(req.body);
    validateProgrammingExercisePayload(payload);

    if (!Number.isInteger(exerciseId) || exerciseId <= 0) {
      return res.status(400).json({ error: "Ejercicio invalido." });
    }

    await assertProgrammingExerciseNameAvailable(payload.name, {
      excludeId: exerciseId,
    });

    const result = await query(
      `
        update programming_exercises
        set
          name = $2,
          family = $3,
          category = $4,
          primary_muscle = $5,
          movement_pattern = $6,
          equipment = $7,
          coaching_notes = $8,
          updated_at = now()
        where id = $1
        returning *
      `,
      [
        exerciseId,
        payload.name,
        payload.family,
        payload.category,
        payload.primaryMuscle,
        payload.movementPattern,
        payload.equipment,
        payload.coachingNotes,
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Ejercicio no encontrado." });
    }

    res.json(mapProgrammingExerciseRow(result.rows[0]));
  })
);

app.patch(
  "/api/programming/exercises/:id/active",
  requireProgramEditor,
  asyncHandler(async (req, res) => {
    const exerciseId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(exerciseId) || exerciseId <= 0) {
      return res.status(400).json({ error: "Ejercicio invalido." });
    }

    const result = await query(
      `
        update programming_exercises
        set
          is_active = $2,
          updated_at = now()
        where id = $1
        returning *
      `,
      [exerciseId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Ejercicio no encontrado." });
    }

    res.json(mapProgrammingExerciseRow(result.rows[0]));
  })
);

app.post(
  "/api/programming/programs",
  requireProgramEditor,
  asyncHandler(async (req, res) => {
    const payload = normalizeClassProgramPayload(req.body);
    validateClassProgramPayload(payload);
    await assertProgrammingReferencesExist(payload);

    const userId = Number(req.authUser?.id || 0);
    let programId = 0;

    await withClient(async (client) => {
      await client.query("begin");

      try {
        const result = await client.query(
          `
            insert into class_programs (
              class_date,
              sport,
              title,
              class_group,
              focus_area,
              method_id,
              duration_minutes,
              objective,
              general_notes,
              is_active,
              created_by_user_id,
              updated_by_user_id
            )
            values ($1, $10, $2, $3, $4, $5, $6, $7, $8, true, $9, $9)
            returning id
          `,
          [
            payload.classDate,
            payload.title,
            payload.classGroup,
            payload.focusArea,
            payload.methodId,
            payload.durationMinutes,
            payload.objective,
            payload.generalNotes,
            userId,
            payload.sport,
          ]
        );

        programId = Number(result.rows[0]?.id || 0);
        await replaceClassProgramItems(client, programId, payload.items);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    const program = await readClassProgramById(programId, req.authUser);
    res.status(201).json(program);
  })
);

app.put(
  "/api/programming/programs/:id",
  requireProgramEditor,
  asyncHandler(async (req, res) => {
    const programId = Number(req.params.id);
    const payload = normalizeClassProgramPayload(req.body);
    validateClassProgramPayload(payload);
    await assertProgrammingReferencesExist(payload);

    if (!Number.isInteger(programId) || programId <= 0) {
      return res.status(400).json({ error: "Programación invalida." });
    }

    const userId = Number(req.authUser?.id || 0);
    let updated = false;

    await withClient(async (client) => {
      await client.query("begin");

      try {
        const result = await client.query(
          `
            update class_programs
            set
              class_date = $2,
              sport = $11,
              title = $3,
              class_group = $4,
              focus_area = $5,
              method_id = $6,
              duration_minutes = $7,
              objective = $8,
              general_notes = $9,
              updated_by_user_id = $10,
              updated_at = now()
            where id = $1 and coach_id is null
              and ((sport is null and $11::text is null)
                or not exists (select 1 from class_program_enrollments where class_program_id = $1))
            returning id
          `,
          [
            programId,
            payload.classDate,
            payload.title,
            payload.classGroup,
            payload.focusArea,
            payload.methodId,
            payload.durationMinutes,
            payload.objective,
            payload.generalNotes,
            userId,
            payload.sport,
          ]
        );

        if (!result.rows.length) {
          throw httpError(409, "No puedes modificar una sesión publicada ni cambiar el público de una clase con inscritos.");
        }

        await replaceClassProgramItems(client, programId, payload.items);
        await client.query("commit");
        updated = true;
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    if (!updated) {
      return res.status(404).json({ error: "Programación no encontrada." });
    }

    const program = await readClassProgramById(programId, req.authUser);
    res.json(program);
  })
);

app.patch(
  "/api/programming/programs/:id/active",
  requireProgramEditor,
  asyncHandler(async (req, res) => {
    const programId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(programId) || programId <= 0) {
      return res.status(400).json({ error: "Programación invalida." });
    }

    const result = await query(
      `
        update class_programs
        set
          is_active = $2,
          updated_by_user_id = $3,
          updated_at = now()
        where id = $1
          and ($4 or coach_id is null)
        returning id
      `,
      [programId, isActive, Number(req.authUser?.id || 0), req.authUser.role === "administrador"]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Programación no encontrada." });
    }

    const program = await readClassProgramById(programId, req.authUser);
    res.json(program);
  })
);

app.post(
  "/api/programming/programs/:id/enrollments",
  requireProgrammingAccess,
  asyncHandler(async (req, res) => {
    const programId = Number(req.params.id);
    const payload = normalizeProgrammingEnrollmentPayload(req.body);
    validateProgrammingEnrollmentPayload(payload);

    if (!Number.isInteger(programId) || programId <= 0) {
      return res.status(400).json({ error: "Programación invalida." });
    }

    await assertClassProgramExists(programId);
    await assertAthleteExistsForProgramming(payload.athleteId);

    const userId = Number(req.authUser?.id || 0);

    const existingEnrollmentResult = await query(
      `
        select id
        from class_program_enrollments
        where class_program_id = $1
          and athlete_id = $2
        limit 1
      `,
      [programId, payload.athleteId]
    );

    if (existingEnrollmentResult.rows.length) {
      await query(
        `
          update class_program_enrollments
          set
            updated_by_user_id = $3,
            updated_at = now()
          where class_program_id = $1
            and athlete_id = $2
        `,
        [programId, payload.athleteId, userId]
      );
    } else {
      await query(
        `
          insert into class_program_enrollments (
            class_program_id,
            athlete_id,
            general_notes,
            created_by_user_id,
            updated_by_user_id
          )
          values ($1, $2, '', $3, $3)
        `,
        [programId, payload.athleteId, userId]
      );
    }

    const program = await readClassProgramById(programId);
    res.status(201).json(program);
  })
);

app.delete(
  "/api/programming/programs/:programId/enrollments/:enrollmentId",
  requireProgrammingAccess,
  asyncHandler(async (req, res) => {
    const programId = Number(req.params.programId);
    const enrollmentId = Number(req.params.enrollmentId);

    if (!Number.isInteger(programId) || programId <= 0) {
      return res.status(400).json({ error: "Programación invalida." });
    }

    if (!Number.isInteger(enrollmentId) || enrollmentId <= 0) {
      return res.status(400).json({ error: "Inscripción invalida." });
    }

    const result = await query(
      `
        delete from class_program_enrollments
        where id = $1
          and class_program_id = $2
          and exists (select 1 from class_programs where id = $2 and sport is null)
        returning id
      `,
      [enrollmentId, programId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Inscripción no encontrada." });
    }

    res.status(204).send();
  })
);

app.put(
  "/api/programming/programs/:programId/enrollments/:enrollmentId/results",
  requireProgrammingAccess,
  asyncHandler(async (req, res) => {
    const programId = Number(req.params.programId);
    const enrollmentId = Number(req.params.enrollmentId);
    const payload = normalizeProgrammingEnrollmentResultsPayload(req.body);
    validateProgrammingEnrollmentResultsPayload(payload);

    if (!Number.isInteger(programId) || programId <= 0) {
      return res.status(400).json({ error: "Programación invalida." });
    }

    if (!Number.isInteger(enrollmentId) || enrollmentId <= 0) {
      return res.status(400).json({ error: "Inscripción invalida." });
    }

    const userId = Number(req.authUser?.id || 0);

    await withClient(async (client) => {
      await client.query("begin");

      try {
        const enrollmentResult = await client.query(
          `
            select id
            from class_program_enrollments
            where id = $1
              and class_program_id = $2
              and exists (select 1 from class_programs where id = $2 and sport is null)
            limit 1
          `,
          [enrollmentId, programId]
        );

        if (!enrollmentResult.rows.length) {
          throw httpError(404, "Inscripción no encontrada.");
        }

        const programItemsResult = await client.query(
          `
            select
              cpi.sort_order,
              pe.name as exercise_name
            from class_program_items cpi
            join programming_exercises pe
              on pe.id = cpi.exercise_id
            where cpi.class_program_id = $1
            order by cpi.sort_order asc, cpi.id asc
          `,
          [programId]
        );

        const itemsBySortOrder = new Map(
          programItemsResult.rows.map((row) => [
            Number(row.sort_order || 0),
            String(row.exercise_name || ""),
          ])
        );

        const invalidResult = payload.results.find(
          (item) => !itemsBySortOrder.has(Number(item.itemSortOrder || 0))
        );

        if (invalidResult) {
          throw httpError(
            400,
            "Uno de los resultados no coincide con un ejercicio vigente de la clase."
          );
        }

        await client.query(
          `
            update class_program_enrollments
            set
              general_notes = $2,
              updated_by_user_id = $3,
              updated_at = now()
            where id = $1
          `,
          [enrollmentId, payload.generalNotes, userId]
        );

        await replaceClassProgramEnrollmentResults(
          client,
          enrollmentId,
          payload.results.map((item) => ({
            ...item,
            exerciseNameSnapshot:
              itemsBySortOrder.get(Number(item.itemSortOrder || 0)) || "",
          })),
          userId
        );

        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    const program = await readClassProgramById(programId);
    res.json(program);
  })
);

app.get("/api/bootstrap", asyncHandler(async (req, res) => {
  const isAssistantOperative = req.authUser?.role === "asistente_operativo";
  const hasAccountingAccess = userHasAccountingAccess(req.authUser);
  const hasProgrammingAccess = req.authUser?.role === "administrador";
  const hasInventoryAccess = req.authUser?.role === "administrador";
  const hasInventoryProductLinkAccess =
    hasInventoryAccess || userHasOperationalWriteAccess(req.authUser);
  const hasBusinessProductAccess = hasInventoryProductLinkAccess;

  const [
    catalogResult,
    movementResult,
    boxMovementResult,
    portfolioResult,
    notesResult,
    clientResult,
    athleteResult,
    collectionResult,
    transferResult,
    adjustmentResult,
    closureResult,
    voidResult,
    programmingMethods,
    programmingExercises,
    classPrograms,
    accountingDocumentsResult,
    inventoryAssetsResult,
    inventoryProductsResult,
    inventoryStockMovementsResult,
    businessProductsResult,
    businessProductComponentsResult,
    salesComboRulesResult,
    userActivitiesResult,
    wodbusterPaymentsResult,
  ] =
    await Promise.all([
    query(
      `
        select id, group_name, value, default_amount, sort_order, is_active, created_at, updated_at
        from catalog_items
        order by group_name asc, sort_order asc, value asc
      `
    ),
    query(
      `
        select
          m.*,
          coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
          u.username as registered_by_username
        from movements m
        left join app_users u
          on u.id = m.registered_by_user_id
        where m.voided_at is null
        ${isAssistantOperative ? "and m.created_at >= now() - interval '24 hours'" : ""}
        order by m.movement_date desc, m.updated_at desc, m.id desc
      `
    ),
    query(
      `
        select
          m.*,
          coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
          u.username as registered_by_username
        from movements m
        left join app_users u
          on u.id = m.registered_by_user_id
        where m.voided_at is null
        order by m.movement_date desc, m.updated_at desc, m.id desc
      `
    ),
    query(
      `
        select
          m.*,
          coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
          u.username as registered_by_username
        from movements m
        left join app_users u
          on u.id = m.registered_by_user_id
        where m.balance_due > 0 and m.voided_at is null
        order by m.movement_date desc, m.updated_at desc, m.id desc
      `
    ),
    isAssistantOperative
      ? Promise.resolve({ rows: [] })
      : query(
          `
            select note_type, note_key, content
            from report_notes
            order by note_type asc, note_key asc
          `
        ),
    query(
      `
        select *
        from clients
        order by is_active desc, full_name asc, id asc
      `
    ),
    hasProgrammingAccess
      ? query(
          `
            select *
            from athletes
            order by is_active desc, full_name asc, id asc
          `
        )
      : Promise.resolve({ rows: [] }),
    query(
      `
        select
          mc.*,
          coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
          u.username as registered_by_username
        from movement_collections mc
        join movements m on m.id = mc.movement_id and m.voided_at is null
        join app_users u
          on u.id = mc.registered_by_user_id
        order by mc.collection_date desc, mc.created_at desc, mc.id desc
      `
    ),
    query(
      `
        select
          bt.*,
          coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
          u.username as registered_by_username
        from box_transfers bt
        join app_users u
          on u.id = bt.registered_by_user_id
        where bt.voided_at is null
        order by bt.transfer_date desc, bt.created_at desc, bt.id desc
      `
    ),
    query(`
      select a.id, a.payment_method, a.balance_before, a.balance_after, a.reason,
        a.created_at, (a.created_at at time zone 'America/Bogota')::date::text as adjustment_date,
        coalesce(nullif(u.full_name, ''), u.username) as registered_by_name
      from box_balance_adjustments a
      join app_users u on u.id = a.registered_by_user_id
      order by a.created_at desc, a.id desc
    `),
    userHasOperationalWriteAccess(req.authUser) ? query(`
      select c.id, c.payment_method as "boxName", c.closure_date::text as date,
        c.expected, c.counted, c.notes, c.status, c.created_at as "createdAt",
        c.reviewed_at as "reviewedAt", c.review_reason as "reviewReason",
        c.adjustment_id as "adjustmentId",
        coalesce(nullif(u.full_name,''), u.username) as "registeredBy",
        coalesce(nullif(r.full_name,''), r.username) as "reviewedBy"
      from box_closures c join app_users u on u.id = c.registered_by_user_id
      left join app_users r on r.id = c.reviewed_by_user_id
      order by (c.status = 'pending') desc, c.created_at desc, c.id desc
    `) : Promise.resolve({ rows: [] }),
    hasInventoryAccess ? query(`
      select v.*, coalesce(nullif(u.full_name,''), u.username) as "voidedBy"
      from (
        select id, movement_type as kind, movement_date::text as date, total_amount as amount,
          concat_ws(' · ', client_name, category, description, payment_method) as detail,
          voided_at as "voidedAt", void_reason as reason, voided_by_user_id
        from movements where voided_at is not null
        union all
        select id, 'Traslado', transfer_date::text, amount,
          concat_ws(' · ', source_payment_method, target_payment_method, notes),
          voided_at, void_reason, voided_by_user_id
        from box_transfers where voided_at is not null
      ) v join app_users u on u.id = v.voided_by_user_id
      order by v."voidedAt" desc, v.id desc
    `) : Promise.resolve({ rows: [] }),
    hasProgrammingAccess ? listProgrammingMethods() : Promise.resolve([]),
    hasProgrammingAccess ? listProgrammingExercises() : Promise.resolve([]),
    hasProgrammingAccess ? listClassPrograms() : Promise.resolve([]),
    hasAccountingAccess
      ? query(
          `
            select
              ad.*,
              coalesce(nullif(u.full_name, ''), u.username) as uploaded_by_name,
              u.username as uploaded_by_username,
              coalesce(download_counts.download_count, 0) as download_count,
              latest_download.created_at as last_downloaded_at,
              latest_download.downloaded_by_name as last_downloaded_by_name,
              latest_download.downloaded_by_username as last_downloaded_by_username
            from accounting_documents ad
            join app_users u
              on u.id = ad.uploaded_by_user_id
            left join lateral (
              select count(*)::int as download_count
              from accounting_document_downloads addl
              where addl.accounting_document_id = ad.id
            ) download_counts on true
            left join lateral (
              select
                addl.created_at,
                coalesce(nullif(du.full_name, ''), du.username) as downloaded_by_name,
                du.username as downloaded_by_username
              from accounting_document_downloads addl
              join app_users du
                on du.id = addl.downloaded_by_user_id
              where addl.accounting_document_id = ad.id
              order by addl.created_at desc, addl.id desc
              limit 1
            ) latest_download on true
            order by ad.accounting_date desc, ad.created_at desc, ad.id desc
          `
        )
      : Promise.resolve({ rows: [] }),
    hasInventoryAccess
      ? query(
          `
            select *
            from inventory_assets
            order by is_active desc, name asc, id asc
          `
        )
      : Promise.resolve({ rows: [] }),
    hasInventoryProductLinkAccess
      ? query(
          `
            select *
            from inventory_products
            order by is_active desc, name asc, id asc
          `
        )
      : Promise.resolve({ rows: [] }),
    hasInventoryAccess
      ? query(
          `
            select
              ism.*, m.voided_at as source_voided_at,
              ip.name as product_name,
              ip.area as product_area,
              ip.unit_name as product_unit_name,
              coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
              u.username as registered_by_username
            from inventory_stock_movements ism
            left join movements m on m.id = ism.source_movement_id
            join inventory_products ip
              on ip.id = ism.inventory_product_id
            join app_users u
              on u.id = ism.registered_by_user_id
            order by ism.movement_date desc, ism.created_at desc, ism.id desc
          `
        )
      : Promise.resolve({ rows: [] }),
    hasBusinessProductAccess
      ? query(
          `
            select
              bp.*,
              bip.name as inventory_product_name,
              bip.area as inventory_product_area,
              bip.item_kind as inventory_product_kind,
              bip.unit_name as inventory_product_unit_name,
              ip.name as direct_inventory_product_name,
              ip.unit_name as direct_inventory_product_unit_name
            from business_products bp
            left join inventory_products bip
              on bip.id = bp.inventory_product_id
            left join inventory_products ip
              on ip.id = bp.direct_inventory_product_id
            order by bp.is_active desc, bp.business_line asc, bp.item_type asc, bp.name asc, bp.id asc
          `
        )
      : Promise.resolve({ rows: [] }),
    hasBusinessProductAccess
      ? query(
          `
            select
              bpc.*,
              ip.name as inventory_product_name,
              ip.area as inventory_product_area,
              ip.unit_name as inventory_product_unit_name
            from business_product_components bpc
            join inventory_products ip
              on ip.id = bpc.inventory_product_id
            order by bpc.business_product_id asc, bpc.sort_order asc, bpc.id asc
          `
        )
      : Promise.resolve({ rows: [] }),
    hasBusinessProductAccess
      ? listSalesComboRulesRows()
      : Promise.resolve({ rows: [] }),
    listUserActivities(req.authUser),
    userHasWodBusterAccess(req.authUser)
      ? query(
          `
            select
              wp.*,
              m.payment_status as movement_payment_status,
              m.paid_amount as movement_paid_amount,
              m.balance_due as movement_balance_due,
              m.payment_method as movement_payment_method,
              m.category as movement_category,
              m.movement_date as linked_movement_date,
              m.client_name as linked_movement_client_name,
              m.description as linked_movement_description,
              m.total_amount as linked_movement_total_amount,
              m.source_system as linked_movement_source_system,
              coalesce(nullif(mu.full_name, ''), mu.username) as movement_registered_by_name,
              coalesce(nullif(ru.full_name, ''), ru.username) as reviewed_by_name,
              coalesce(candidate_matches.items, '[]'::jsonb) as movement_matches
            from wodbuster_payment_imports wp
            left join movements m
              on m.id = wp.movement_id
            left join app_users mu
              on mu.id = m.registered_by_user_id
            left join app_users ru
              on ru.id = wp.reviewed_by_user_id
            left join lateral (
              select jsonb_agg(
                jsonb_build_object(
                  'id', candidate.id,
                  'movementDate', candidate.movement_date,
                  'clientName', candidate.client_name,
                  'description', candidate.description,
                  'paymentStatus', candidate.payment_status,
                  'paymentMethod', candidate.payment_method,
                  'totalAmount', candidate.total_amount,
                  'paidAmount', candidate.paid_amount,
                  'balanceDue', candidate.balance_due,
                  'sourceSystem', candidate.source_system,
                  'registeredBy', candidate.registered_by_name,
                  'dateDistance', candidate.date_distance
                )
                order by candidate.date_distance, candidate.movement_date desc, candidate.id desc
              ) as items
              from (
                select
                  cm.*,
                  coalesce(nullif(cmu.full_name, ''), cmu.username, 'Sistema / histórico')
                    as registered_by_name,
                  abs(
                    cm.movement_date -
                    (wp.paid_at at time zone 'America/Bogota')::date
                  ) as date_distance
                from movements cm
                left join app_users cmu
                  on cmu.id = cm.registered_by_user_id
                where wp.status = 'pending_review'
                  and cm.voided_at is null
                  and wp.paid_at is not null
                  and cm.business_line = 'Gimnasio'
                  and cm.movement_type = 'Ingreso'
                  and cm.movement_date between
                    (wp.paid_at at time zone 'America/Bogota')::date - 7
                    and (wp.paid_at at time zone 'America/Bogota')::date + 7
                  and (
                    abs(cm.paid_amount - wp.amount) <= 0.01
                    or (
                      cm.payment_status = 'Pagado'
                      and abs(cm.total_amount - wp.amount) <= 0.01
                    )
                  )
                  and not exists (
                    select 1
                    from wodbuster_payment_imports linked_wp
                    where linked_wp.movement_id = cm.id
                      and linked_wp.id <> wp.id
                  )
                order by
                  abs(
                    cm.movement_date -
                    (wp.paid_at at time zone 'America/Bogota')::date
                  ),
                  cm.movement_date desc,
                  cm.id desc
                limit 12
              ) candidate
            ) candidate_matches on true
            order by wp.paid_at desc nulls last, wp.id desc
          `
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const wodbusterClientState = buildWodBusterClientState(clientResult.rows);
  res.json({
    lists: mapCatalogRows(catalogResult.rows),
    catalogItems: mapCatalogItemRows(catalogResult.rows),
    movements: movementResult.rows.map(mapMovementRow),
    boxMovements: boxMovementResult.rows.map(mapMovementRow),
    portfolioMovements: portfolioResult.rows.map(mapMovementRow),
    clients: clientResult.rows.map(mapClientRow),
    athletes: athleteResult.rows.map(mapProgrammingAthleteRow),
    collections: collectionResult.rows.map(mapCollectionRow),
    boxTransfers: transferResult.rows.map(mapBoxTransferRow),
    boxClosures: closureResult.rows,
    voidHistory: voidResult.rows,
    boxAdjustments: adjustmentResult.rows.map((row) => ({
      id: row.id,
      boxName: row.payment_method,
      before: Number(row.balance_before),
      after: Number(row.balance_after),
      reason: row.reason,
      date: row.adjustment_date,
      createdAt: row.created_at,
      registeredBy: row.registered_by_name,
    })),
    programmingMethods,
    programmingExercises,
    classPrograms,
    accountingDocuments: accountingDocumentsResult.rows.map(mapAccountingDocumentRow),
    inventoryAssets: inventoryAssetsResult.rows.map(mapInventoryAssetRow),
    inventoryProducts: inventoryProductsResult.rows.map(mapInventoryProductRow),
    inventoryStockMovements:
      inventoryStockMovementsResult.rows.map(mapInventoryStockMovementRow),
    businessProducts: businessProductsResult.rows.map(mapBusinessProductRow),
    businessProductComponents:
      businessProductComponentsResult.rows.map(mapBusinessProductComponentRow),
    salesComboRules: salesComboRulesResult.rows.map(mapSalesComboRuleRow),
    userActivities: userActivitiesResult.rows.map(mapUserActivityRow),
    wodbusterPayments: wodbusterPaymentsResult.rows.map((row) =>
      mapWodBusterPaymentRow(row, wodbusterClientState)
    ),
    wodbusterIntegration: userHasWodBusterAccess(req.authUser)
      ? getWodBusterConfigStatus()
      : { configured: false },
    notes: mapNotesRows(notesResult.rows),
  });
}));

app.post(
  "/api/accounting-documents",
  requireAccountingAccess,
  asyncHandler(async (req, res) => {
    const payload = normalizeAccountingDocumentPayload(req.body);
    validateAccountingDocumentPayload(payload);

    const fileBuffer = decodeBase64FileData(payload.fileDataBase64);
    if (!fileBuffer.length) {
      return res.status(400).json({
        error: "No se pudo leer el archivo adjunto.",
      });
    }

    const result = await query(
      `
        insert into accounting_documents (
          accounting_date,
          business_line,
          document_area,
          document_type,
          reference,
          notes,
          original_name,
          mime_type,
          file_size,
          file_content,
          uploaded_by_user_id,
          updated_by_user_id
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        returning *,
          $13::text as uploaded_by_name,
          $14::text as uploaded_by_username
      `,
      [
        payload.accountingDate,
        payload.businessLine,
        payload.documentArea,
        payload.documentType,
        payload.reference,
        payload.notes,
        payload.originalName,
        payload.mimeType,
        payload.fileSize,
        fileBuffer,
        Number(req.authUser.id),
        Number(req.authUser.id),
        req.authUser.fullName || req.authUser.username || "Sistema",
        req.authUser.username || "",
      ]
    );

    res.status(201).json(mapAccountingDocumentRow(result.rows[0]));
  })
);

app.put(
  "/api/accounting-documents/:id",
  requireAccountingAccess,
  asyncHandler(async (req, res) => {
    const documentId = Number(req.params.id);
    if (!Number.isInteger(documentId) || documentId <= 0) {
      return res.status(400).json({ error: "Documento inválido." });
    }

    const payload = normalizeAccountingDocumentPayload(req.body);
    validateAccountingDocumentMetadataPayload(payload);

    const existingResult = await query(
      `
        select *
        from accounting_documents
        where id = $1
        limit 1
      `,
      [documentId]
    );

    if (!existingResult.rows.length) {
      return res.status(404).json({ error: "Documento no encontrado." });
    }

    const existing = existingResult.rows[0];
    const hasReplacementFile = Boolean(payload.fileDataBase64);
    const fileBuffer = hasReplacementFile
      ? decodeBase64FileData(payload.fileDataBase64)
      : Buffer.alloc(0);

    if (hasReplacementFile && !fileBuffer.length) {
      return res.status(400).json({
        error: "No se pudo leer el archivo adjunto para reemplazar el soporte.",
      });
    }

    const result = await query(
      `
        update accounting_documents
        set
          accounting_date = $1,
          business_line = $2,
          document_area = $3,
          document_type = $4,
          reference = $5,
          notes = $6,
          original_name = $7,
          mime_type = $8,
          file_size = $9,
          file_content = $10,
          updated_by_user_id = $11,
          updated_at = now()
        where id = $12
        returning *,
          $13::text as uploaded_by_name,
          $14::text as uploaded_by_username
      `,
      [
        payload.accountingDate,
        payload.businessLine,
        payload.documentArea,
        payload.documentType,
        payload.reference,
        payload.notes,
        hasReplacementFile ? payload.originalName : existing.original_name,
        hasReplacementFile ? payload.mimeType : existing.mime_type,
        hasReplacementFile ? payload.fileSize : existing.file_size,
        hasReplacementFile ? fileBuffer : existing.file_content,
        Number(req.authUser.id),
        documentId,
        req.authUser.fullName || req.authUser.username || "Sistema",
        req.authUser.username || "",
      ]
    );

    res.json(mapAccountingDocumentRow(result.rows[0]));
  })
);

app.get(
  "/api/accounting-documents/:id/file",
  requireAccountingAccess,
  asyncHandler(async (req, res) => {
    const documentId = Number(req.params.id);
    if (!Number.isInteger(documentId) || documentId <= 0) {
      return res.status(400).json({ error: "Documento inválido." });
    }

    const result = await query(
      `
        select id, original_name, mime_type, file_content
        from accounting_documents
        where id = $1
        limit 1
      `,
      [documentId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Documento no encontrado." });
    }

    const row = result.rows[0];
    await query(
      `
        insert into accounting_document_downloads (
          accounting_document_id,
          downloaded_by_user_id
        )
        values ($1, $2)
      `,
      [documentId, Number(req.authUser.id)]
    );
    const safeName = sanitizeDownloadName(row.original_name || `soporte-${documentId}`);
    res.setHeader("Content-Type", row.mime_type || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
    );
    res.send(row.file_content);
  })
);

app.get(
  "/api/analysis",
  requireAccountingAccess,
  asyncHandler(async (req, res) => {
    const filters = normalizeFinancialAnalysisFilters(
      req.query,
      getCurrentIsoDateInBogota()
    );
    const analysis = await readFinancialAnalysis(query, filters);
    res.json(analysis.report);
  })
);

app.get(
  "/api/analysis/export",
  requireAccountingAccess,
  asyncHandler(async (req, res) => {
    const filters = normalizeFinancialAnalysisFilters(
      req.query,
      getCurrentIsoDateInBogota()
    );
    const analysis = await readFinancialAnalysis(query, filters);
    const workbook = createFinancialAnalysisWorkbook(analysis);
    const lineSuffix = filters.line
      ? `-${filters.line.toLowerCase()}`
      : "-todas-lineas";
    const fileName = `analisis-petit-${filters.from}-a-${filters.to}${lineSuffix}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
    );
    res.send(workbook);
  })
);

app.post("/api/import/excel", requireAdmin, asyncHandler(async (req, res) => {
  const payload = normalizeExcelImportPayload(req.body);
  validateExcelImportPayload(payload);

  const report = await importExcelWorkbook(payload, Number(req.authUser.id));
  res.status(201).json(report);
}));

app.get(
  "/api/integrations/wodbuster/status",
  requireWodBusterAccess,
  asyncHandler(async (_req, res) => {
    res.json(getWodBusterConfigStatus());
  })
);

app.post(
  "/api/integrations/wodbuster/fetch",
  requireWodBusterAccess,
  asyncHandler(async (req, res) => {
    const payload = normalizeWodBusterFetchPayload(req.body);
    validateWodBusterFetchPayload(payload);

    const result = await fetchWodBusterPaymentsForRequest(payload);
    const report = await stageWodBusterPayments(
      result.payments,
      Number(req.authUser.id)
    );
    res.status(201).json({
      message: "Los pagos se descargaron para revisión. No se creó ningún movimiento.",
      host: result.endpointHost,
      range: {
        fromDate: payload.fromDate,
        toDate: payload.toDate,
      },
      ...report,
    });
  })
);

app.post(
  "/api/integrations/wodbuster/payments/:id/register",
  requireWodBusterAccess,
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.id);
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      throw httpError(400, "El pago de WodBuster no es válido.");
    }

    const payload = normalizeWodBusterReviewPayload(req.body);
    const movement = await registerWodBusterPayment(
      paymentId,
      payload,
      Number(req.authUser.id)
    );
    res.status(201).json({
      message: `El pago quedó registrado como ${movement.estadoPago.toLowerCase()}.`,
      movement,
    });
  })
);

app.post(
  "/api/integrations/wodbuster/payments/:id/match",
  requireWodBusterAccess,
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.id);
    const movementId = Number(req.body.movementId || 0);
    const notes = String(req.body.notes || "").trim();
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      throw httpError(400, "El pago de WodBuster no es válido.");
    }
    if (!Number.isInteger(movementId) || movementId <= 0) {
      throw httpError(400, "Selecciona la transacción existente que deseas cruzar.");
    }

    const movement = await matchWodBusterPaymentToMovement(
      paymentId,
      movementId,
      notes,
      Number(req.authUser.id)
    );
    res.json({
      message: `El pago quedó gestionado y cruzado con el movimiento #${movement.id}.`,
      movement,
    });
  })
);

app.post(
  "/api/integrations/wodbuster/payments/:id/confirm",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.id);
    const notes = String(req.body.notes || "").trim();
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      throw httpError(400, "El pago de WodBuster no es válido.");
    }

    await setWodBusterPaymentReviewStatus(paymentId, {
      fromStatus: "pending_review",
      toStatus: "imported",
      notes:
        notes ||
        "Confirmado por administración como gestionado sin movimiento vinculado.",
      userId: Number(req.authUser.id),
      clearMovement: true,
    });
    res.json({
      message: "El pago quedó gestionado sin crear ni vincular un movimiento.",
    });
  })
);

app.post(
  "/api/integrations/wodbuster/payments/:id/dismiss",
  requireWodBusterAccess,
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.id);
    const reason = String(req.body.reason || "").trim();
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      throw httpError(400, "El pago de WodBuster no es válido.");
    }
    if (reason.length < 4) {
      throw httpError(400, "Escribe una razón de al menos 4 caracteres.");
    }

    await setWodBusterPaymentReviewStatus(paymentId, {
      fromStatus: "pending_review",
      toStatus: "dismissed",
      notes: reason,
      userId: Number(req.authUser.id),
    });
    res.json({ message: "El registro se retiró de la bandeja pendiente." });
  })
);

app.post(
  "/api/integrations/wodbuster/payments/:id/reopen",
  requireWodBusterAccess,
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.id);
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      throw httpError(400, "El pago de WodBuster no es válido.");
    }

    await setWodBusterPaymentReviewStatus(paymentId, {
      fromStatus: "dismissed",
      toStatus: "pending_review",
      notes: "",
      userId: null,
    });
    res.json({ message: "El pago volvió a la bandeja para revisión." });
  })
);

app.post(
  "/api/import/clients-users-workbook",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const payload = normalizeUsersClientsImportPayload(req.body);
    validateUsersClientsImportPayload(payload);

    const report = await importUsersWorkbookClients(payload);
    res.status(201).json(report);
  })
);

app.post("/api/movements", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const payload = normalizeMovementPayload(req.body);
  validateMovementPayload(payload, { requireIncomeClient: true });

  const movement = await withClient(async (client) => {
    await client.query("begin");

    try {
      await assertMovementInventoryProductSelection(client, payload);

      const result = await client.query(
        `
          insert into movements (
            business_line,
            movement_date,
            movement_type,
            category,
            business_product_id,
            client_name,
            description,
            payment_status,
            payment_method,
            total_amount,
            paid_amount,
            balance_due,
            cash_flow,
            inventory_product_id,
            inventory_quantity,
            inventory_effect,
            year,
            month_number,
            month_name,
            notes,
            registered_by_user_id
          )
          values (
            $1, $2, $3, $4, $5, $6, $7, $8,
            $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
            $21
          )
          returning *
        `,
        [
          payload.linea,
          payload.fecha,
          payload.tipo,
          payload.categoria,
          payload.businessProductId || null,
          payload.cliente,
          payload.descripcion,
          payload.estadoPago,
          payload.medioPago,
          payload.valorTotal,
          payload.abono,
          payload.saldoPendiente,
          payload.flujoNeto,
          payload.inventoryProductId || null,
          payload.inventoryProductId ? payload.inventoryQuantity : 0,
          payload.inventoryEffect,
          payload.ano,
          payload.mesNumero,
          payload.mesNombre,
          payload.observaciones,
          Number(req.authUser.id),
        ]
      );

      const movementRow = result.rows[0];
      await applyMovementInventoryLink(
        client,
        Number(movementRow.id),
        payload,
        Number(req.authUser.id)
      );

      await client.query("commit");
      return movementRow;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });

  res.status(201).json(
    mapMovementRow({
      ...movement,
      registered_by_name:
        req.authUser.fullName || req.authUser.username || "Sistema",
      registered_by_username: req.authUser.username || "",
    })
  );
}));

app.put("/api/movements/:id", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const movementId = Number(req.params.id);
  await assertMovementMutationAllowed(req.authUser, movementId);

  const payload = normalizeMovementPayload(req.body);
  validateMovementPayload(payload, {
    requireIncomeClient: true,
    requireEditJustification:
      req.authUser?.role === "asistente_operativo",
    requireObservationMinOnEdit: true,
  });

  const existingMovementResult = await query(
    `
      select *
      from movements
      where id = $1 and voided_at is null
      limit 1
    `,
    [movementId]
  );

  if (!existingMovementResult.rows.length) {
    return res.status(404).json({ error: "Movimiento no encontrado." });
  }

  const previousSnapshot = mapMovementRow(existingMovementResult.rows[0]);
  const collectionsResult = await query(
    `
      select coalesce(sum(amount), 0) as collected_amount
      from movement_collections
      where movement_id = $1
    `,
    [movementId]
  );
  const collectedAmount = Number(
    collectionsResult.rows[0]?.collected_amount || 0
  );

  if (collectedAmount > 0 && payload.tipo !== previousSnapshot.tipo) {
    return res.status(400).json({
      error:
        "No puedes cambiar el tipo del movimiento porque ya tiene pagos o cobros registrados.",
    });
  }

  if (payload.abono < collectedAmount) {
    return res.status(400).json({
      error:
        "El abono no puede ser menor al valor ya registrado en pagos/cobros.",
    });
  }

  const updatedMovementRow = await withClient(async (client) => {
    await client.query("begin");

    try {
      await lockActiveMovement(client, movementId);
      await assertMovementInventoryProductSelection(client, payload, {
        allowInactiveInventoryProductId:
          previousSnapshot.inventoryProductId || 0,
        allowHistoricalInventoryEffect:
          previousSnapshot.inventoryEffect || "ninguno",
      });
      await revertMovementInventoryLink(client, movementId);

      const result = await client.query(
        `
          update movements
          set
            business_line = $2,
            movement_date = $3,
            movement_type = $4,
            category = $5,
            business_product_id = $6,
            client_name = $7,
            description = $8,
            payment_status = $9,
            payment_method = $10,
            total_amount = $11,
            paid_amount = $12,
            balance_due = $13,
            cash_flow = $14,
            inventory_product_id = $15,
            inventory_quantity = $16,
            inventory_effect = $17,
            year = $18,
            month_number = $19,
            month_name = $20,
            notes = $21,
            updated_at = now()
          where id = $1
          returning *
        `,
        [
          movementId,
          payload.linea,
          payload.fecha,
          payload.tipo,
          payload.categoria,
          payload.businessProductId || null,
          payload.cliente,
          payload.descripcion,
          payload.estadoPago,
          payload.medioPago,
          payload.valorTotal,
          payload.abono,
          payload.saldoPendiente,
          payload.flujoNeto,
          payload.inventoryProductId || null,
          payload.inventoryProductId ? payload.inventoryQuantity : 0,
          payload.inventoryEffect,
          payload.ano,
          payload.mesNumero,
          payload.mesNombre,
          payload.observaciones,
        ]
      );

      if (!result.rows.length) {
        throw httpError(404, "Movimiento no encontrado.");
      }

      const paymentMethodChanged =
        payload.medioPago !== previousSnapshot.medioPago;
      const paidOnlyThroughCollections =
        collectedAmount > 0 &&
        Math.abs(Number(payload.abono || 0) - collectedAmount) < 0.005;

      if (paymentMethodChanged && paidOnlyThroughCollections) {
        await client.query(
          `
            update movement_collections
            set
              payment_method = $2,
              updated_at = now()
            where movement_id = $1
          `,
          [movementId, payload.medioPago]
        );
      }

      if (paymentMethodChanged) {
        await client.query(
          `
            insert into box_payment_method_edit_audits (
              entry_type,
              source_id,
              movement_id,
              previous_payment_method,
              new_payment_method,
              justification,
              edited_by_user_id
            )
            values ('movement', $1, $1, $2, $3, $4, $5)
          `,
          [
            movementId,
            previousSnapshot.medioPago,
            payload.medioPago,
            payload.justificacionEdicion || payload.observaciones,
            Number(req.authUser.id),
          ]
        );
      }

      await applyMovementInventoryLink(
        client,
        movementId,
        payload,
        Number(req.authUser.id),
        {
          allowInactiveBusinessProductId: Number(
            previousSnapshot.businessProductId || 0
          ),
        }
      );

      await client.query("commit");
      return result.rows[0];
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });

  const updatedMovement = mapMovementRow(updatedMovementRow);

  if (req.authUser?.role === "asistente_operativo") {
    await query(
      `
        insert into movement_edit_audits (
          movement_id,
          edited_by_user_id,
          justification,
          before_snapshot,
          after_snapshot
        )
        values ($1, $2, $3, $4::jsonb, $5::jsonb)
      `,
      [
        movementId,
        Number(req.authUser.id),
        payload.justificacionEdicion,
        JSON.stringify(previousSnapshot),
        JSON.stringify(updatedMovement),
      ]
    );
  }

  res.json(updatedMovement);
}));

app.delete("/api/movements/:id", requireAdmin, asyncHandler(async (req, res) => {
  const movementId = Number(req.params.id);
  await assertMovementMutationAllowed(req.authUser, movementId);
  await withClient((client) => withLockedCash(client, () =>
    voidMovement(client, movementId, req.body?.reason, req.authUser.id)
  ));
  res.status(204).send();
}));

app.post("/api/movements/:id/collections", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const movementId = Number(req.params.id);

  if (!Number.isInteger(movementId) || movementId <= 0) {
    return res.status(400).json({ error: "Movimiento invalido." });
  }

  const payload = normalizeCollectionPayload(req.body);
  validateCollectionPayload(payload);

  const movementResult = await query(
    `
      select *
      from movements
      where id = $1 and voided_at is null
      limit 1
    `,
    [movementId]
  );

  if (!movementResult.rows.length) {
    return res.status(404).json({ error: "Movimiento no encontrado." });
  }

  const movementRow = movementResult.rows[0];
  const movement = mapMovementRow(movementRow);
  const pendingBalance = Number(movement.saldoPendiente || 0);

  if (!["Ingreso", "Gasto", "Costo"].includes(movement.tipo)) {
    return res.status(400).json({
      error: "Este tipo de movimiento no permite registrar pagos parciales.",
    });
  }

  if (!(pendingBalance > 0)) {
    return res.status(400).json({
      error: "El movimiento seleccionado ya no tiene saldo pendiente.",
    });
  }

  if (payload.amount > pendingBalance) {
    return res.status(400).json({
      error: "El pago no puede ser mayor que el saldo pendiente.",
    });
  }

  const paymentMethodResult = await query(
    `
      select 1
      from catalog_items
      where group_name = 'mediosPago'
        and value = $1
        and is_active = true
      limit 1
    `,
    [payload.paymentMethod]
  );

  if (!paymentMethodResult.rows.length) {
    return res.status(400).json({
      error: "La caja seleccionada para el pago no existe o esta inactiva.",
    });
  }

  const previousCollectionsResult = await query(
    `
      select coalesce(sum(amount), 0) as collected_amount
      from movement_collections
      where movement_id = $1
    `,
    [movementId]
  );
  const previousCollectionsAmount = Number(
    previousCollectionsResult.rows[0]?.collected_amount || 0
  );
  const directPaymentAmount = Math.max(
    Number(movement.abono || 0) - previousCollectionsAmount,
    0
  );
  const movementPaymentMethod =
    directPaymentAmount > 0 ? movement.medioPago : payload.paymentMethod;

  const nextPaidAmount = Number(movement.abono || 0) + payload.amount;
  const totalAmount = Number(movement.valorTotal || 0);
  const nextBalance = Math.max(totalAmount - nextPaidAmount, 0);
  const nextStatus = resolvePaymentStatus(nextPaidAmount, totalAmount);
  const nextCashFlow = movement.tipo === "Ingreso" ? nextPaidAmount : nextPaidAmount * -1;

  const savedRows = await withClient(async (client) => {
    await client.query("begin");

    try {
      const locked = await lockActiveMovement(client, movementId);
      if (Number(locked.paid_amount) !== Number(movementRow.paid_amount) ||
          Number(locked.total_amount) !== Number(movementRow.total_amount) ||
          locked.payment_method !== movementRow.payment_method || locked.movement_type !== movementRow.movement_type) {
        throw httpError(409, "El movimiento cambió. Recarga antes de registrar el abono.");
      }
      const collectionResult = await client.query(
        `
          insert into movement_collections (
            movement_id,
            collection_date,
            amount,
            payment_method,
            notes,
            registered_by_user_id
          )
          values ($1, $2, $3, $4, $5, $6)
          returning *
        `,
        [
          movementId,
          payload.collectionDate,
          payload.amount,
          payload.paymentMethod,
          payload.notes,
          Number(req.authUser.id),
        ]
      );

      const updatedMovementResult = await client.query(
        `
          update movements
          set
            paid_amount = $2,
            balance_due = $3,
            payment_status = $4,
            cash_flow = $5,
            payment_method = $6,
            updated_at = now()
          where id = $1
          returning *
        `,
        [
          movementId,
          nextPaidAmount,
          nextBalance,
          nextStatus,
          nextCashFlow,
          movementPaymentMethod,
        ]
      );

      await client.query("commit");
      return {
        collection: collectionResult.rows[0],
        movement: updatedMovementResult.rows[0],
      };
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });

  res.status(201).json({
    collection: mapCollectionRow({
      ...savedRows.collection,
      registered_by_name:
        req.authUser.fullName || req.authUser.username || "Sistema",
      registered_by_username: req.authUser.username || "",
    }),
    movement: mapMovementRow(savedRows.movement),
  });
}));

app.patch(
  "/api/box-entries/:entryType/:id/payment-method",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const entryType = String(req.params.entryType || "").trim();
    const sourceId = Number(req.params.id);
    const paymentMethod = String(req.body.paymentMethod || "").trim();
    const justification = String(req.body.justification || "").trim();

    if (!["movement", "collection"].includes(entryType)) {
      throw httpError(400, "El tipo de movimiento de caja no es válido.");
    }
    if (!Number.isInteger(sourceId) || sourceId <= 0) {
      throw httpError(400, "El movimiento de caja no es válido.");
    }
    if (!paymentMethod) {
      throw httpError(400, "Selecciona la caja correcta.");
    }
    if (justification.length < 10) {
      throw httpError(
        400,
        "Escribe una justificación de al menos 10 caracteres para corregir la caja."
      );
    }

    const result = await withClient(async (client) => {
      await client.query("begin");

      try {
        const activeMethodResult = await client.query(
          `
            select 1
            from catalog_items
            where group_name = 'mediosPago'
              and value = $1
              and is_active = true
            limit 1
          `,
          [paymentMethod]
        );
        if (!activeMethodResult.rows.length) {
          throw httpError(400, "La caja seleccionada no existe o está inactiva.");
        }

        let movementId = 0;
        let previousPaymentMethod = "";
        let movementRow = null;
        let collectionRow = null;

        if (entryType === "movement") {
          const movementResult = await client.query(
            "select * from movements where id = $1 and voided_at is null for update",
            [sourceId]
          );
          movementRow = movementResult.rows[0] || null;
          if (!movementRow) {
            throw httpError(404, "El movimiento relacionado ya no existe.");
          }

          movementId = Number(movementRow.id);
          previousPaymentMethod = String(movementRow.payment_method || "");
          const collectionsResult = await client.query(
            `
              select coalesce(sum(amount), 0) as total
              from movement_collections
              where movement_id = $1
            `,
            [movementId]
          );
          const collectionsTotal = Number(collectionsResult.rows[0]?.total || 0);
          const paidOnlyThroughCollections =
            collectionsTotal > 0 &&
            Math.abs(Number(movementRow.paid_amount || 0) - collectionsTotal) < 0.005;

          if (paidOnlyThroughCollections) {
            await client.query(
              `
                update movement_collections
                set payment_method = $2, updated_at = now()
                where movement_id = $1
              `,
              [movementId, paymentMethod]
            );
          }

          const updatedMovementResult = await client.query(
            `
              update movements
              set payment_method = $2, updated_at = now()
              where id = $1
              returning *
            `,
            [movementId, paymentMethod]
          );
          movementRow = updatedMovementResult.rows[0];

          await client.query(
            `
              update promotion_registrations
              set payment_method = $2, updated_at = now()
              where movement_id = $1
            `,
            [movementId, paymentMethod]
          );
        } else {
          const collectionResult = await client.query(
            `
              select mc.*, m.paid_amount
              from movement_collections mc
              join movements m on m.id = mc.movement_id
              where mc.id = $1 and m.voided_at is null
              for update of mc, m
            `,
            [sourceId]
          );
          const currentCollection = collectionResult.rows[0] || null;
          if (!currentCollection) {
            throw httpError(404, "El cobro o pago relacionado ya no existe.");
          }

          movementId = Number(currentCollection.movement_id);
          previousPaymentMethod = String(currentCollection.payment_method || "");
          const updatedCollectionResult = await client.query(
            `
              update movement_collections
              set payment_method = $2, updated_at = now()
              where id = $1
              returning *
            `,
            [sourceId, paymentMethod]
          );
          collectionRow = updatedCollectionResult.rows[0];

          const collectionsResult = await client.query(
            `
              select coalesce(sum(amount), 0) as total
              from movement_collections
              where movement_id = $1
            `,
            [movementId]
          );
          const collectionsTotal = Number(collectionsResult.rows[0]?.total || 0);
          const paidOnlyThroughCollections =
            collectionsTotal > 0 &&
            Math.abs(Number(currentCollection.paid_amount || 0) - collectionsTotal) < 0.005;

          if (paidOnlyThroughCollections) {
            const updatedMovementResult = await client.query(
              `
                update movements
                set payment_method = $2, updated_at = now()
                where id = $1
                returning *
              `,
              [movementId, paymentMethod]
            );
            movementRow = updatedMovementResult.rows[0];
          } else {
            const movementResult = await client.query(
              "select * from movements where id = $1",
              [movementId]
            );
            movementRow = movementResult.rows[0] || null;
          }
        }

        if (previousPaymentMethod !== paymentMethod) {
          await client.query(
            `
              insert into box_payment_method_edit_audits (
                entry_type,
                source_id,
                movement_id,
                previous_payment_method,
                new_payment_method,
                justification,
                edited_by_user_id
              )
              values ($1, $2, $3, $4, $5, $6, $7)
            `,
            [
              entryType,
              sourceId,
              movementId,
              previousPaymentMethod,
              paymentMethod,
              justification,
              Number(req.authUser.id),
            ]
          );
        }

        await client.query("commit");
        return { movementRow, collectionRow };
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.json({
      message: "La caja se corrigió y los registros vinculados quedaron actualizados.",
      movement: result.movementRow ? mapMovementRow(result.movementRow) : null,
      collection: result.collectionRow
        ? mapCollectionRow({
            ...result.collectionRow,
            registered_by_name:
              req.authUser.fullName || req.authUser.username || "Sistema",
            registered_by_username: req.authUser.username || "",
          })
        : null,
    });
  })
);

app.get(
  "/api/merchandise-orders",
  requireOperationalWriteAccess,
  asyncHandler(async (_req, res) => {
    res.json({
      orders: await listMerchandiseOrders(),
    });
  })
);

app.post(
  "/api/merchandise-orders",
  requireOperationalWriteAccess,
  asyncHandler(async (req, res) => {
    const payload = normalizeMerchandiseOrderPayload(req.body);
    validateMerchandiseOrderPayload(payload);

    const orderId = await withClient(async (client) => {
      await client.query("begin");

      try {
        const clientResult = await client.query(
          `
            select *
            from clients
            where id = $1
              and is_active = true
              and is_client = true
            limit 1
          `,
          [payload.clientId]
        );

        if (!clientResult.rows.length) {
          throw httpError(400, "Selecciona un cliente activo para el pedido.");
        }

        for (const item of payload.items) {
          if (item.businessProductId > 0) {
            continue;
          }

          const inventoryResult = await client.query(
            `
              select *
              from inventory_products
              where id = $1
                and is_active = true
              limit 1
            `,
            [item.inventoryProductId]
          );
          if (!inventoryResult.rows.length) {
            throw httpError(
              400,
              "Uno de los productos de inventario no existe o esta inactivo."
            );
          }

          const inventoryProduct = inventoryResult.rows[0];
          const existingBusinessResult = await client.query(
            `
              select id
              from business_products
              where inventory_product_id = $1
              order by is_active desc, id asc
              limit 1
            `,
            [inventoryProduct.id]
          );
          if (existingBusinessResult.rows.length) {
            item.businessProductId = Number(
              existingBusinessResult.rows[0].id
            );
            continue;
          }

          const createdBusinessResult = await client.query(
            `
              insert into business_products (
                name,
                business_line,
                inventory_product_id,
                item_type,
                category,
                default_amount,
                direct_inventory_product_id,
                direct_inventory_quantity,
                notes,
                is_active
              )
              values ($1, $2, $3, 'Producto', $4, $5, $6, $7, $8, true)
              returning id
            `,
            [
              inventoryProduct.name,
              inventoryProduct.area === "Restaurante"
                ? "Restaurante"
                : "Gimnasio",
              inventoryProduct.id,
              inventoryProduct.category || "Mercancia Petit",
              Number(inventoryProduct.sale_price || item.unitPrice || 0),
              inventoryProduct.tracks_stock ? inventoryProduct.id : null,
              inventoryProduct.tracks_stock ? 1 : 0,
              "Ficha comercial creada automaticamente desde pedidos.",
            ]
          );
          item.businessProductId = Number(createdBusinessResult.rows[0].id);
        }

        const requestedProductIds = [
          ...new Set(payload.items.map((item) => item.businessProductId)),
        ];
        const productsResult = await client.query(
          `
            select *
            from business_products
            where id = any($1::bigint[])
              and is_active = true
          `,
          [requestedProductIds]
        );
        const productsById = new Map(
          productsResult.rows.map((row) => [Number(row.id), row])
        );

        if (productsById.size !== requestedProductIds.length) {
          throw httpError(
            400,
            "Uno de los productos del pedido no existe o esta inactivo."
          );
        }
        if (
          [...productsById.values()].some(
            (product) =>
              String(product.item_type || "").trim().toLowerCase() ===
              "servicio"
          )
        ) {
          throw httpError(
            400,
            "Los pedidos de prendas solo permiten productos inventariables, no servicios."
          );
        }

        const businessLines = new Set(
          payload.items.map(
            (item) => productsById.get(item.businessProductId).business_line
          )
        );
        if (businessLines.size !== 1) {
          throw httpError(
            400,
            "Todos los productos del pedido deben pertenecer a la misma linea de negocio."
          );
        }

        const paymentMethodResult = await client.query(
          `
            select 1
            from catalog_items
            where group_name = 'mediosPago'
              and value = $1
              and is_active = true
            limit 1
          `,
          [payload.paymentMethod]
        );
        if (!paymentMethodResult.rows.length) {
          throw httpError(
            400,
            "La caja seleccionada no existe o esta inactiva."
          );
        }

        const orderResult = await client.query(
          `
            insert into merchandise_orders (
              client_id,
              order_date,
              expected_date,
              status,
              total_amount,
              notes,
              created_by_user_id
            )
            values ($1, $2, $3, 'pedido', $4, $5, $6)
            returning id
          `,
          [
            payload.clientId,
            payload.orderDate,
            payload.expectedDate || null,
            payload.totalAmount,
            payload.notes,
            Number(req.authUser.id),
          ]
        );
        const createdOrderId = Number(orderResult.rows[0].id);
        const clientRow = clientResult.rows[0];
        const firstProduct = productsById.get(payload.items[0].businessProductId);
        const singleProductId =
          requestedProductIds.length === 1 ? requestedProductIds[0] : null;
        const description = buildMerchandiseOrderDescription(
          createdOrderId,
          payload.items,
          productsById
        );
        const paymentStatus = derivePaymentStatus(
          payload.totalAmount,
          payload.initialPayment
        );
        const [year, monthNumber] = payload.orderDate.split("-").map(Number);
        const movementResult = await client.query(
          `
            insert into movements (
              business_line,
              movement_date,
              movement_type,
              category,
              business_product_id,
              client_name,
              description,
              payment_status,
              payment_method,
              total_amount,
              paid_amount,
              balance_due,
              cash_flow,
              inventory_product_id,
              inventory_quantity,
              inventory_effect,
              year,
              month_number,
              month_name,
              notes,
              registered_by_user_id
            )
            values (
              $1, $2, 'Ingreso', $3, $4, $5, $6, $7, $8, $9,
              $10, $11, $10, null, 0, 'ninguno', $12, $13, $14, $15, $16
            )
            returning id
          `,
          [
            firstProduct.business_line,
            payload.orderDate,
            firstProduct.category || "Sueteres Petit",
            singleProductId,
            clientRow.full_name,
            description,
            paymentStatus,
            payload.paymentMethod,
            payload.totalAmount,
            payload.initialPayment,
            Number((payload.totalAmount - payload.initialPayment).toFixed(2)),
            year,
            monthNumber,
            monthNames[(monthNumber || 1) - 1] || "",
            [payload.notes, `Pedido de prendas #${createdOrderId}`]
              .filter(Boolean)
              .join(" | "),
            Number(req.authUser.id),
          ]
        );
        const movementId = Number(movementResult.rows[0].id);

        await client.query(
          `
            update merchandise_orders
            set movement_id = $2
            where id = $1
          `,
          [createdOrderId, movementId]
        );

        for (const item of payload.items) {
          const product = productsById.get(item.businessProductId);
          await client.query(
            `
              insert into merchandise_order_items (
                order_id,
                business_product_id,
                product_name,
                size_label,
                color_label,
                quantity,
                extra_stock_quantity,
                unit_price
              )
              values ($1, $2, $3, $4, $5, $6, $7, $8)
            `,
            [
              createdOrderId,
              item.businessProductId,
              product.name,
              item.size,
              item.color,
              item.quantity,
              item.extraStockQuantity,
              item.unitPrice,
            ]
          );
        }

        await client.query("commit");
        return createdOrderId;
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.status(201).json({
      order: await getMerchandiseOrderById(orderId),
    });
  })
);

app.patch(
  "/api/merchandise-orders/:id/status",
  requireOperationalWriteAccess,
  asyncHandler(async (req, res) => {
    const orderId = Number(req.params.id);
    const nextStatus = String(req.body.status || "").trim().toLowerCase();

    if (!Number.isInteger(orderId) || orderId <= 0) {
      throw httpError(400, "Pedido invalido.");
    }
    if (
      !["produccion", "recibido", "entregado", "cancelado"].includes(
        nextStatus
      )
    ) {
      throw httpError(400, "El estado solicitado no es valido.");
    }
    if (
      nextStatus === "cancelado" &&
      req.authUser?.role !== "administrador"
    ) {
      throw httpError(403, "Solo el administrador puede cancelar pedidos.");
    }

    await withClient(async (client) => {
      await client.query("begin");

      try {
        const orderResult = await client.query(
          `
            select
              mo.*,
              m.paid_amount,
              m.balance_due
            from merchandise_orders mo
            left join movements m
              on m.id = mo.movement_id
            where mo.id = $1
            for update of mo
          `,
          [orderId]
        );

        if (!orderResult.rows.length) {
          throw httpError(404, "Pedido no encontrado.");
        }

        const orderRow = orderResult.rows[0];
        validateMerchandiseStatusTransition(orderRow, nextStatus);

        if (nextStatus === "recibido") {
          await receiveMerchandiseOrder(
            client,
            orderRow,
            Number(req.authUser.id)
          );
        } else if (nextStatus === "entregado") {
          await deliverMerchandiseOrder(
            client,
            orderRow,
            Number(req.authUser.id)
          );
        } else if (nextStatus === "cancelado") {
          if (Number(orderRow.paid_amount || 0) > 0) {
            throw httpError(
              400,
              "El pedido tiene abonos. Registra primero la devolucion antes de cancelarlo."
            );
          }

          if (orderRow.movement_id) {
            await voidMovement(client, orderRow.movement_id, "Cancelación del pedido #" + orderId, req.authUser.id);
          }
        }

        await client.query(
          `
            update merchandise_orders
            set
              status = $2,
              received_at = case
                when $2 = 'recibido' then now()
                else received_at
              end,
              delivered_at = case
                when $2 = 'entregado' then now()
                else delivered_at
              end,
              cancelled_at = case
                when $2 = 'cancelado' then now()
                else cancelled_at
              end,
              updated_at = now()
            where id = $1
          `,
          [orderId, nextStatus]
        );

        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.json({
      order: await getMerchandiseOrderById(orderId),
    });
  })
);

app.post("/api/box-closures", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const result = await withClient((client) => submitClosure(client, req.body, req.authUser.id));
  res.status(201).json(result);
}));

app.patch("/api/box-closures/:id", requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(400, "Cierre inválido.");
  const result = await withClient((client) => reviewClosure(client, id, req.body, req.authUser.id));
  res.json(result);
}));

app.post("/api/box-adjustments", requireAdmin, asyncHandler(async (req, res) => {
  const result = await withClient((client) => adjustCash(client, req.body, req.authUser.id));
  res.status(201).json(result);
}));

app.post("/api/inventory/products/:id/count", requireAdmin, asyncHandler(async (req, res) => {
  const productId = Number(req.params.id);
  if (!Number.isSafeInteger(productId) || productId <= 0) {
    throw httpError(400, "Producto inválido.");
  }
  const result = await withClient((client) => adjustStock(client, productId, req.body, req.authUser.id));
  res.status(201).json(result);
}));

app.post("/api/box-transfers", requireOperationalWriteAccess, asyncHandler(async (req, res) => {
  const payload = normalizeBoxTransferPayload(req.body);
  validateBoxTransferPayload(payload);

  const transferRow = await withClient((client) => withLockedCash(client, async () => {
    const methods = await listActivePaymentMethodsFromClient(client);

    if (!methods.includes(payload.sourcePaymentMethod)) {
      throw httpError(400, "La caja de origen no existe o esta inactiva.");
    }

    if (!methods.includes(payload.targetPaymentMethod)) {
      throw httpError(400, "La caja destino no existe o esta inactiva.");
    }

    const balances = await calculatePaymentBoxBalancesFromClient(client);
    const sourceBalance = Number(balances[payload.sourcePaymentMethod] || 0);

    if (sourceBalance < payload.amount) {
      throw httpError(
        400,
        `La caja ${payload.sourcePaymentMethod} no tiene saldo suficiente para mover ${payload.amount}.`
      );
    }

    const result = await client.query(
      `
        insert into box_transfers (
          transfer_date,
          source_payment_method,
          target_payment_method,
          amount,
          notes,
          registered_by_user_id
        )
        values ($1, $2, $3, $4, $5, $6)
        returning *
      `,
      [
        payload.transferDate,
        payload.sourcePaymentMethod,
        payload.targetPaymentMethod,
        payload.amount,
        payload.notes,
        Number(req.authUser.id),
      ]
    );

    return result.rows[0];
  }));

  res.status(201).json(
    mapBoxTransferRow({
      ...transferRow,
      registered_by_name:
        req.authUser.fullName || req.authUser.username || "Sistema",
      registered_by_username: req.authUser.username || "",
    })
  );
}));

app.delete("/api/box-transfers/:id", requireAdmin, asyncHandler(async (req, res) => {
  const transferId = Number(req.params.id);

  if (!Number.isInteger(transferId) || transferId <= 0) {
    return res.status(400).json({ error: "Traslado invalido." });
  }

  await withClient((client) => voidTransfer(client, transferId, req.body?.reason, req.authUser.id));

  res.status(204).send();
}));

app.post("/api/notes", requireAdmin, asyncHandler(async (req, res) => {
  const noteType = String(req.body.noteType || "").trim();
  const noteKey = String(req.body.noteKey || "").trim();
  const content = String(req.body.content || "");

  if (!["daily", "weekly"].includes(noteType)) {
    return res.status(400).json({ error: "Tipo de nota invalido." });
  }

  if (!noteKey) {
    return res.status(400).json({ error: "La llave de la nota es obligatoria." });
  }

  await query(
    `
      insert into report_notes (note_type, note_key, content)
      values ($1, $2, $3)
      on conflict (note_type, note_key)
      do update set content = excluded.content, updated_at = now()
    `,
    [noteType, noteKey, content]
  );

  res.json({
    noteType,
    noteKey,
    content,
  });
}));

app.post("/api/catalogs/:group/items", requireAdmin, asyncHandler(async (req, res) => {
  const group = String(req.params.group || "");
  const value = String(req.body.value || "").trim();
  const defaultAmount = Math.max(Number(req.body.defaultAmount || 0), 0);

  if (!catalogGroups.has(group)) {
    return res.status(400).json({ error: "Grupo de catalogo invalido." });
  }

  if (protectedCatalogGroups.has(group)) {
    return res.status(400).json({
      error:
        "Este catalogo es estructural del sistema. No se pueden agregar nuevos valores desde la interfaz.",
    });
  }

  if (!value) {
    return res.status(400).json({ error: "El valor es obligatorio." });
  }

  const result = await query(
    `
      insert into catalog_items (
        group_name,
        value,
        default_amount,
        sort_order,
        is_active,
        updated_at
      )
      values (
        $1,
        $2,
        $3,
        coalesce((select max(sort_order) + 1 from catalog_items where group_name = $1), 1),
        true,
        now()
      )
      on conflict (group_name, value)
      do update set
        is_active = true,
        default_amount = $3,
        updated_at = now()
      returning *
    `,
    [group, value, defaultAmount]
  );

  res.status(201).json(mapCatalogItemRow(result.rows[0]));
}));

app.patch("/api/catalogs/:group/items/:id", requireAdmin, asyncHandler(async (req, res) => {
  const group = String(req.params.group || "");
  const itemId = Number(req.params.id);
  const hasValue = Object.prototype.hasOwnProperty.call(req.body || {}, "value");
  const hasActive = Object.prototype.hasOwnProperty.call(req.body || {}, "isActive");
  const hasDefaultAmount = Object.prototype.hasOwnProperty.call(
    req.body || {},
    "defaultAmount"
  );
  const nextValue = hasValue ? String(req.body.value || "").trim() : null;
  const nextActive = hasActive ? Boolean(req.body.isActive) : null;
  const nextDefaultAmount = hasDefaultAmount
    ? Math.max(Number(req.body.defaultAmount || 0), 0)
    : null;

  if (!catalogGroups.has(group)) {
    return res.status(400).json({ error: "Grupo de catalogo invalido." });
  }

  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: "Item de catalogo invalido." });
  }

  if (!hasValue && !hasActive && !hasDefaultAmount) {
    return res.status(400).json({
      error: "Debes enviar un nuevo nombre, valor sugerido o un cambio de estado.",
    });
  }

  if (protectedCatalogGroups.has(group)) {
    return res.status(400).json({
      error:
        "Este catalogo es estructural del sistema. No se puede editar ni inactivar desde la interfaz.",
    });
  }

  if (hasValue && !nextValue) {
    return res.status(400).json({ error: "El nombre del item es obligatorio." });
  }

  try {
    const updatedItem = await withClient(async (client) => {
      await client.query("begin");

      try {
        const currentResult = await client.query(
          `
            select *
            from catalog_items
            where id = $1 and group_name = $2
            limit 1
          `,
          [itemId, group]
        );

        if (!currentResult.rows.length) {
          throw httpError(404, "Item de catalogo no encontrado.");
        }

        const currentRow = currentResult.rows[0];
        const currentValue = String(currentRow.value || "");
        const finalValue = hasValue ? nextValue : currentValue;
        const finalActive = hasActive ? nextActive : Boolean(currentRow.is_active);
        const finalDefaultAmount = hasDefaultAmount
          ? nextDefaultAmount
          : Number(currentRow.default_amount || 0);

        const result = await client.query(
          `
            update catalog_items
            set
              value = $3,
              is_active = $4,
              default_amount = $5,
              updated_at = now()
            where id = $1 and group_name = $2
            returning *
          `,
          [itemId, group, finalValue, finalActive, finalDefaultAmount]
        );

        if (hasValue && finalValue !== currentValue) {
          await syncCatalogValueRename(client, group, currentValue, finalValue);
        }

        await client.query("commit");
        return result.rows[0];
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.json(mapCatalogItemRow(updatedItem));
  } catch (error) {
    if (error?.code === "23505") {
      return res.status(409).json({
        error: "Ya existe un item con ese nombre dentro de esta lista.",
      });
    }

    throw error;
  }
}));

app.delete("/api/catalogs/:group/items", requireAdmin, asyncHandler(async (_req, res) => {
  res.status(405).json({
    error: "Los items del catalogo ya no se eliminan. Debes inactivarlos.",
  });
}));

app.post(
  "/api/inventory/assets",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const payload = normalizeInventoryAssetPayload(req.body);
    validateInventoryAssetPayload(payload);

    const result = await query(
      `
        insert into inventory_assets (
          name,
          category,
          location,
          condition_status,
          brand_model,
          serial_number,
          purchase_date,
          purchase_value,
          notes,
          is_active
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
        returning *
      `,
      [
        payload.name,
        payload.category,
        payload.location,
        payload.conditionStatus,
        payload.brandModel,
        payload.serialNumber,
        payload.purchaseDate || null,
        payload.purchaseValue,
        payload.notes,
      ]
    );

    res.status(201).json(mapInventoryAssetRow(result.rows[0]));
  })
);

app.put(
  "/api/inventory/assets/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const assetId = Number(req.params.id);
    const payload = normalizeInventoryAssetPayload(req.body);
    validateInventoryAssetPayload(payload);

    if (!Number.isInteger(assetId) || assetId <= 0) {
      return res.status(400).json({ error: "Activo invalido." });
    }

    const result = await query(
      `
        update inventory_assets
        set
          name = $2,
          category = $3,
          location = $4,
          condition_status = $5,
          brand_model = $6,
          serial_number = $7,
          purchase_date = $8,
          purchase_value = $9,
          notes = $10,
          updated_at = now()
        where id = $1
        returning *
      `,
      [
        assetId,
        payload.name,
        payload.category,
        payload.location,
        payload.conditionStatus,
        payload.brandModel,
        payload.serialNumber,
        payload.purchaseDate || null,
        payload.purchaseValue,
        payload.notes,
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Activo no encontrado." });
    }

    res.json(mapInventoryAssetRow(result.rows[0]));
  })
);

app.patch(
  "/api/inventory/assets/:id/active",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const assetId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(assetId) || assetId <= 0) {
      return res.status(400).json({ error: "Activo invalido." });
    }

    const result = await query(
      `
        update inventory_assets
        set
          is_active = $2,
          updated_at = now()
        where id = $1
        returning *
      `,
      [assetId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Activo no encontrado." });
    }

    res.json(mapInventoryAssetRow(result.rows[0]));
  })
);

app.post(
  "/api/inventory/products",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const payload = normalizeInventoryProductPayload(req.body);
    validateInventoryProductPayload(payload);

    const product = await withClient(async (client) => {
      await client.query("begin");

      try {
        const result = await client.query(
          `
            insert into inventory_products (
              name,
              area,
              item_kind,
              tracks_stock,
              category,
              unit_name,
              current_stock,
              minimum_stock,
              cost_price,
              sale_price,
              notes,
              is_active
            )
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true)
            returning *
          `,
          [
            payload.name,
            payload.area,
            payload.itemKind,
            payload.tracksStock,
            payload.category,
            payload.unitName,
            payload.currentStock,
            payload.minimumStock,
            payload.costPrice,
            payload.salePrice,
            payload.notes,
          ]
        );

        const productRow = result.rows[0];

        if (payload.currentStock > 0) {
          await client.query(
            `
              insert into inventory_stock_movements (
                inventory_product_id,
                movement_date,
                movement_type,
                quantity,
                unit_cost,
                stock_before,
                stock_after,
                reference,
                notes,
                registered_by_user_id
              )
              values ($1, $2, 'entrada', $3, $4, 0, $3, $5, $6, $7)
            `,
            [
              productRow.id,
              getCurrentIsoDateInBogota(),
              payload.currentStock,
              payload.costPrice,
              "Saldo inicial",
              payload.notes,
              Number(req.authUser.id),
            ]
          );
        }

        await client.query("commit");
        return productRow;
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.status(201).json(mapInventoryProductRow(product));
  })
);

app.put(
  "/api/inventory/products/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const productId = Number(req.params.id);
    const payload = normalizeInventoryProductPayload(req.body);
    validateInventoryProductPayload(payload);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Producto invalido." });
    }

    const product = await withClient(async (client) => {
      await client.query("begin");

      try {
        const currentResult = await client.query(
          `
            select *
            from inventory_products
            where id = $1
            limit 1
            for update
          `,
          [productId]
        );

        if (!currentResult.rows.length) {
          throw httpError(404, "Producto no encontrado.");
        }

        const currentRow = currentResult.rows[0];
        const currentStock = Number(currentRow.current_stock || 0);
        const nextStock = payload.currentStock;
        const delta = Number((nextStock - currentStock).toFixed(2));

        const result = await client.query(
          `
            update inventory_products
            set
              name = $2,
              area = $3,
              item_kind = $4,
              tracks_stock = $5,
              category = $6,
              unit_name = $7,
              current_stock = $8,
              minimum_stock = $9,
              cost_price = $10,
              sale_price = $11,
              notes = $12,
              updated_at = now()
            where id = $1
            returning *
          `,
          [
            productId,
            payload.name,
            payload.area,
            payload.itemKind,
            payload.tracksStock,
            payload.category,
            payload.unitName,
            nextStock,
            payload.minimumStock,
            payload.costPrice,
            payload.salePrice,
            payload.notes,
          ]
        );

        if (delta !== 0) {
          await client.query(
            `
              insert into inventory_stock_movements (
                inventory_product_id,
                movement_date,
                movement_type,
                quantity,
                unit_cost,
                stock_before,
                stock_after,
                reference,
                notes,
                registered_by_user_id
              )
              values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            `,
            [
              productId,
              getCurrentIsoDateInBogota(),
              delta > 0 ? "ajuste_positivo" : "ajuste_negativo",
              Math.abs(delta),
              payload.costPrice,
              currentStock,
              nextStock,
              "Ajuste manual desde ficha del producto",
              payload.notes,
              Number(req.authUser.id),
            ]
          );
        }

        await client.query("commit");
        return result.rows[0];
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.json(mapInventoryProductRow(product));
  })
);

app.patch(
  "/api/inventory/products/:id/active",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const productId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Producto invalido." });
    }

    const result = await query(
      `
        update inventory_products
        set
          is_active = $2,
          updated_at = now()
        where id = $1
        returning *
      `,
      [productId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Producto no encontrado." });
    }

    res.json(mapInventoryProductRow(result.rows[0]));
  })
);

app.post(
  "/api/inventory/products/:id/movements",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const productId = Number(req.params.id);
    const payload = normalizeInventoryStockMovementPayload(req.body);
    validateInventoryStockMovementPayload(payload);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Producto invalido." });
    }

    const movement = await withClient(async (client) => {
      await client.query("begin");

      try {
        const productResult = await client.query(
          `
            select *
            from inventory_products
            where id = $1
            limit 1
            for update
          `,
          [productId]
        );

        if (!productResult.rows.length) {
          throw httpError(404, "Producto no encontrado.");
        }

        const productRow = productResult.rows[0];
        const stockBefore = Number(productRow.current_stock || 0);
        const delta = getInventoryStockDelta(payload.movementType, payload.quantity);
        const stockAfter = Number((stockBefore + delta).toFixed(2));

        if (stockAfter < 0) {
          throw httpError(
            400,
            `El producto ${productRow.name} no tiene stock suficiente para esa salida o ajuste.`
          );
        }

        const movementResult = await client.query(
          `
            insert into inventory_stock_movements (
              inventory_product_id,
              movement_date,
              movement_type,
              quantity,
              unit_cost,
              stock_before,
              stock_after,
              reference,
              notes,
              registered_by_user_id
            )
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            returning *
          `,
          [
            productId,
            payload.movementDate,
            payload.movementType,
            payload.quantity,
            payload.unitCost,
            stockBefore,
            stockAfter,
            payload.reference,
            payload.notes,
            Number(req.authUser.id),
          ]
        );

        await client.query(
          `
            update inventory_products
            set
              current_stock = $2,
              updated_at = now()
            where id = $1
          `,
          [productId, stockAfter]
        );

        await client.query("commit");

        return {
          ...movementResult.rows[0],
          product_name: productRow.name,
          product_area: productRow.area,
          product_unit_name: productRow.unit_name,
          registered_by_name:
            req.authUser.fullName || req.authUser.username || "Sistema",
          registered_by_username: req.authUser.username || "",
        };
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    res.status(201).json(mapInventoryStockMovementRow(movement));
  })
);

app.post(
  "/api/business-products",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const payload = normalizeBusinessProductPayload(req.body);
    validateBusinessProductPayload(payload);

    const result = await query(
      `
        insert into business_products (
          name,
          business_line,
          inventory_product_id,
          item_type,
          category,
          default_amount,
          direct_inventory_product_id,
          direct_inventory_quantity,
          notes,
          is_active
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
        returning *
      `,
      [
        payload.name,
        payload.businessLine,
        payload.inventoryProductId || null,
        payload.itemType,
        payload.category,
        payload.defaultAmount,
        payload.directInventoryProductId || null,
        payload.directInventoryProductId ? payload.directInventoryQuantity : 0,
        payload.notes,
      ]
    );

    res.status(201).json(mapBusinessProductRow(result.rows[0]));
  })
);

app.put(
  "/api/business-products/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const productId = Number(req.params.id);
    const payload = normalizeBusinessProductPayload(req.body);
    validateBusinessProductPayload(payload);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Producto o servicio invalido." });
    }

    const result = await query(
      `
        update business_products
        set
          name = $2,
          business_line = $3,
          inventory_product_id = $4,
          item_type = $5,
          category = $6,
          default_amount = $7,
          direct_inventory_product_id = $8,
          direct_inventory_quantity = $9,
          notes = $10,
          is_active = true,
          updated_at = now()
        where id = $1
        returning *
      `,
      [
        productId,
        payload.name,
        payload.businessLine,
        payload.inventoryProductId || null,
        payload.itemType,
        payload.category,
        payload.defaultAmount,
        payload.directInventoryProductId || null,
        payload.directInventoryProductId ? payload.directInventoryQuantity : 0,
        payload.notes,
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Producto o servicio no encontrado." });
    }

    res.json(mapBusinessProductRow(result.rows[0]));
  })
);

app.patch(
  "/api/business-products/:id/active",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const productId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Producto o servicio invalido." });
    }

    const result = await query(
      `
        update business_products
        set
          is_active = $2,
          updated_at = now()
        where id = $1
        returning *
      `,
      [productId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Producto o servicio no encontrado." });
    }

    res.json(mapBusinessProductRow(result.rows[0]));
  })
);

app.post(
  "/api/business-products/:id/components",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const businessProductId = Number(req.params.id);
    const payload = normalizeBusinessProductComponentPayload(req.body);
    validateBusinessProductComponentPayload(payload);

    if (!Number.isInteger(businessProductId) || businessProductId <= 0) {
      return res.status(400).json({ error: "Producto o servicio invalido." });
    }

    const result = await withClient(async (client) => {
      await client.query("begin");

      try {
        const productResult = await client.query(
          `
            select id
            from business_products
            where id = $1
            limit 1
            for update
          `,
          [businessProductId]
        );

        if (!productResult.rows.length) {
          throw httpError(404, "Producto o servicio no encontrado.");
        }

        const duplicateResult = await client.query(
          `
            select id
            from business_product_components
            where business_product_id = $1
              and inventory_product_id = $2
            limit 1
          `,
          [businessProductId, payload.inventoryProductId]
        );

        if (duplicateResult.rows.length) {
          throw httpError(
            400,
            "Ese insumo ya hace parte de la receta. Edita el existente o elimínalo primero."
          );
        }

        const insertResult = await client.query(
          `
            insert into business_product_components (
              business_product_id,
              inventory_product_id,
              quantity,
              notes,
              sort_order
            )
            values (
              $1,
              $2,
              $3,
              $4,
              coalesce(
                (select max(sort_order) + 1 from business_product_components where business_product_id = $1),
                1
              )
            )
            returning *
          `,
          [
            businessProductId,
            payload.inventoryProductId,
            payload.quantity,
            payload.notes,
          ]
        );

        await client.query("commit");
        return insertResult.rows[0];
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    const hydrated = await query(
      `
        select
          bpc.*,
          ip.name as inventory_product_name,
          ip.area as inventory_product_area,
          ip.unit_name as inventory_product_unit_name
        from business_product_components bpc
        join inventory_products ip
          on ip.id = bpc.inventory_product_id
        where bpc.id = $1
        limit 1
      `,
      [Number(result.id)]
    );

    res.status(201).json(mapBusinessProductComponentRow(hydrated.rows[0]));
  })
);

app.delete(
  "/api/business-products/:productId/components/:componentId",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const businessProductId = Number(req.params.productId);
    const componentId = Number(req.params.componentId);

    if (
      !Number.isInteger(businessProductId) ||
      businessProductId <= 0 ||
      !Number.isInteger(componentId) ||
      componentId <= 0
    ) {
      return res.status(400).json({ error: "Componente de receta invalido." });
    }

    const result = await query(
      `
        delete from business_product_components
        where id = $1
          and business_product_id = $2
        returning id
      `,
      [componentId, businessProductId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Componente de receta no encontrado." });
    }

    res.status(204).send();
  })
);

app.post(
  "/api/sales-combo-rules",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await ensureSalesComboRulesTable();

    const payload = normalizeSalesComboRulePayload(req.body);
    validateSalesComboRulePayload(payload);

    const targetIds = payload.targetBusinessProductIds?.length
      ? payload.targetBusinessProductIds
      : payload.targetBusinessProductId > 0
        ? [payload.targetBusinessProductId]
        : [];

    const savedRuleIds = await withClient(async (client) => {
      await client.query("begin");

      try {
        await assertSalesComboBusinessProducts(client, payload);

        const upsertResult = await client.query(
          `
            insert into sales_combo_rules (
              name,
              business_line,
              trigger_business_product_id,
              target_business_product_id,
              target_unit_price,
              max_target_units_per_trigger,
              notes,
              is_active
            )
            select
              $1,
              $2,
              $3,
              target_id,
              $4,
              $5,
              $6,
              true
            from unnest($7::bigint[]) as target_id
            on conflict (business_line, trigger_business_product_id, target_business_product_id)
            do update
              set
                name = excluded.name,
                target_unit_price = excluded.target_unit_price,
                max_target_units_per_trigger = excluded.max_target_units_per_trigger,
                notes = excluded.notes,
                is_active = true,
                updated_at = now()
            returning id
          `,
          [
            payload.name,
            payload.businessLine,
            payload.triggerBusinessProductId,
            payload.targetUnitPrice,
            payload.maxTargetUnitsPerTrigger,
            payload.notes,
            targetIds,
          ]
        );

        await client.query("commit");
        return upsertResult.rows.map((row) => Number(row.id || 0)).filter((id) => id > 0);
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    });

    const rulesResult = await listSalesComboRulesRows();
    const savedSet = new Set(savedRuleIds.map((id) => Number(id || 0)));
    const savedRules = rulesResult.rows
      .map(mapSalesComboRuleRow)
      .filter((rule) => savedSet.has(Number(rule.id || 0)));

    res.status(201).json({
      count: savedRules.length,
      rules: savedRules,
    });
  })
);

app.put(
  "/api/sales-combo-rules/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await ensureSalesComboRulesTable();

    const ruleId = Number(req.params.id);
    const payload = normalizeSalesComboRulePayload(req.body);
    validateSalesComboRulePayload(payload, {
      requireSingleTarget: true,
    });
    payload.targetBusinessProductId = Number(
      payload.targetBusinessProductIds?.[0] || payload.targetBusinessProductId || 0
    );

    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      return res.status(400).json({ error: "Regla de combo invalida." });
    }

    let updatedRule;
    try {
      updatedRule = await withClient(async (client) => {
        await client.query("begin");

        try {
          const existingResult = await client.query(
            `
              select id
              from sales_combo_rules
              where id = $1
              limit 1
              for update
            `,
            [ruleId]
          );

          if (!existingResult.rows.length) {
            throw httpError(404, "Regla de combo no encontrada.");
          }

          await assertSalesComboBusinessProducts(client, payload);

          const updateResult = await client.query(
            `
              update sales_combo_rules
              set
                name = $2,
                business_line = $3,
                trigger_business_product_id = $4,
                target_business_product_id = $5,
                target_unit_price = $6,
                max_target_units_per_trigger = $7,
                notes = $8,
                is_active = true,
                updated_at = now()
              where id = $1
              returning *
            `,
            [
              ruleId,
              payload.name,
              payload.businessLine,
              payload.triggerBusinessProductId,
              payload.targetBusinessProductId,
              payload.targetUnitPrice,
              payload.maxTargetUnitsPerTrigger,
              payload.notes,
            ]
          );

          await client.query("commit");
          return updateResult.rows[0];
        } catch (error) {
          await client.query("rollback");
          throw error;
        }
      });
    } catch (error) {
      if (error?.code === "23505") {
        throw httpError(
          400,
          "Ya existe una regla activa o registrada con esa combinacion de productos."
        );
      }
      throw error;
    }

    const hydratedRule = await readSalesComboRuleById(updatedRule.id);
    res.json(hydratedRule || mapSalesComboRuleRow(updatedRule));
  })
);

app.patch(
  "/api/sales-combo-rules/:id/active",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await ensureSalesComboRulesTable();

    const ruleId = Number(req.params.id);
    const isActive = Boolean(req.body.isActive);

    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      return res.status(400).json({ error: "Regla de combo invalida." });
    }

    const result = await query(
      `
        with selected_rule as (
          select
            business_line,
            trigger_business_product_id,
            lower(trim(name)) as normalized_name
          from sales_combo_rules
          where id = $1
          limit 1
        )
        update sales_combo_rules scr
        set
          is_active = $2,
          updated_at = now()
        from selected_rule sr
        where scr.business_line = sr.business_line
          and scr.trigger_business_product_id = sr.trigger_business_product_id
          and lower(trim(scr.name)) = sr.normalized_name
        returning scr.id
      `,
      [ruleId, isActive]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Regla de combo no encontrada." });
    }

    const hydratedRule = await readSalesComboRuleById(ruleId);
    res.json({
      ...(hydratedRule || {}),
      updatedCount: result.rows.length,
      updatedRuleIds: result.rows.map((row) => Number(row.id || 0)),
    });
  })
);

app.get("*", (_req, res) => {
  res.sendFile(path.join(rootDir, "index.html"));
});

function normalizeUserPayload(body) {
  return {
    username: String(body.username || "").trim(),
    password: String(body.password || ""),
    fullName: String(body.fullName || "").trim(),
    role: normalizeRole(body.role),
  };
}

function normalizeBooleanField(value, defaultValue = false) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  if (typeof value === "boolean") {
    return value;
  }

  const normalizedValue = String(value).trim().toLowerCase();
  if (["true", "1", "si", "sÃ­", "yes"].includes(normalizedValue)) {
    return true;
  }

  if (["false", "0", "no"].includes(normalizedValue)) {
    return false;
  }

  return Boolean(value);
}

function normalizeClientPayload(body) {
  return {
    fullName: String(body.fullName || "").trim(),
    alias: String(body.alias || "").trim(),
    documentNumber: String(body.documentNumber || "").trim(),
    phone: String(body.phone || "").trim(),
    email: String(body.email || "").trim(),
    notes: String(body.notes || "").trim(),
    isClient: normalizeBooleanField(body.isClient, true),
    isSupplier: normalizeBooleanField(body.isSupplier, false),
  };
}

function normalizeInventoryAssetPayload(body) {
  return {
    name: String(body.name || "").trim(),
    category: String(body.category || "").trim(),
    location: String(body.location || "").trim(),
    conditionStatus: String(body.conditionStatus || "").trim(),
    brandModel: String(body.brandModel || "").trim(),
    serialNumber: String(body.serialNumber || "").trim(),
    purchaseDate: normalizeDateOnly(body.purchaseDate),
    purchaseValue: Math.max(Number(body.purchaseValue || 0), 0),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeInventoryProductPayload(body) {
  const itemKind = String(body.itemKind || "").trim() || "Insumo";
  const tracksStock = Boolean(body.tracksStock) && itemKind !== "Servicio";

  return {
    name: String(body.name || "").trim(),
    area: String(body.area || "").trim(),
    itemKind,
    tracksStock,
    category: String(body.category || "").trim(),
    unitName: String(body.unitName || "").trim(),
    currentStock: tracksStock ? Math.max(Number(body.currentStock || 0), 0) : 0,
    minimumStock: tracksStock ? Math.max(Number(body.minimumStock || 0), 0) : 0,
    costPrice: tracksStock ? Math.max(Number(body.costPrice || 0), 0) : 0,
    salePrice: Math.max(Number(body.salePrice || 0), 0),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeInventoryStockMovementPayload(body) {
  return {
    movementDate: normalizeDateOnly(body.movementDate),
    movementType: String(body.movementType || "").trim(),
    quantity: Number(body.quantity || 0),
    unitCost: Math.max(Number(body.unitCost || 0), 0),
    reference: String(body.reference || "").trim(),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeBusinessProductPayload(body) {
  const directInventoryProductId = Number(body.directInventoryProductId || 0);
  const inventoryProductId = Number(body.inventoryProductId || 0);
  const category = String(body.category || "").trim();
  const itemType = String(body.itemType || "").trim();

  return {
    name: String(body.name || "").trim(),
    businessLine: String(body.businessLine || "").trim(),
    inventoryProductId: Number.isInteger(inventoryProductId)
      ? inventoryProductId
      : 0,
    itemType: itemType || category || "Producto",
    category,
    defaultAmount: Math.max(Number(body.defaultAmount || 0), 0),
    directInventoryProductId: Number.isInteger(directInventoryProductId)
      ? directInventoryProductId
      : 0,
    directInventoryQuantity: Math.max(Number(body.directInventoryQuantity || 0), 0),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeBusinessProductComponentPayload(body) {
  const inventoryProductId = Number(body.inventoryProductId || 0);

  return {
    inventoryProductId: Number.isInteger(inventoryProductId)
      ? inventoryProductId
      : 0,
    quantity: Number(body.quantity || 0),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeSalesComboRulePayload(body) {
  const triggerBusinessProductId = Number(body.triggerBusinessProductId || 0);
  const rawTargetIds = Array.isArray(body.targetBusinessProductIds)
    ? body.targetBusinessProductIds
    : [body.targetBusinessProductId];
  const targetBusinessProductIds = [...new Set(
    rawTargetIds
      .map((value) => Number(value || 0))
      .filter((value) => Number.isInteger(value) && value > 0)
  )];
  const targetBusinessProductId = Number(
    body.targetBusinessProductId || targetBusinessProductIds[0] || 0
  );
  const maxTargetUnitsPerTrigger = Number(body.maxTargetUnitsPerTrigger || 0);

  return {
    name: String(body.name || "").trim(),
    businessLine: String(body.businessLine || "").trim(),
    triggerBusinessProductId: Number.isInteger(triggerBusinessProductId)
      ? triggerBusinessProductId
      : 0,
    targetBusinessProductId: Number.isInteger(targetBusinessProductId)
      ? targetBusinessProductId
      : 0,
    targetBusinessProductIds,
    targetUnitPrice: Math.max(Number(body.targetUnitPrice || 0), 0),
    maxTargetUnitsPerTrigger: Number.isInteger(maxTargetUnitsPerTrigger)
      ? maxTargetUnitsPerTrigger
      : 0,
    notes: String(body.notes || "").trim(),
  };
}

function validateUserCreationPayload(payload) {
  if (!payload.username) {
    throw httpError(400, "El usuario es obligatorio.");
  }

  if (!payload.role) {
    throw httpError(400, "El perfil del usuario es obligatorio.");
  }

  if (payload.password.length < 10) {
    throw httpError(
      400,
      "La contraseña debe tener al menos 10 caracteres."
    );
  }
}

function validateClientPayload(payload) {
  if (!payload.fullName) {
    throw httpError(400, "El nombre del cliente es obligatorio.");
  }

  if (!payload.isClient && !payload.isSupplier) {
    throw httpError(400, "Selecciona al menos un perfil: cliente o proveedor.");
  }

  if (
    payload.email &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)
  ) {
    throw httpError(400, "El correo del cliente no es valido.");
  }
}

function validateInventoryAssetPayload(payload) {
  if (!payload.name) {
    throw httpError(400, "El nombre del activo es obligatorio.");
  }

  if (!payload.category) {
    throw httpError(400, "La categoria del activo es obligatoria.");
  }

  if (
    payload.conditionStatus &&
    !["Operativo", "En mantenimiento", "Fuera de servicio"].includes(
      payload.conditionStatus
    )
  ) {
    throw httpError(400, "El estado del activo no es valido.");
  }
}

function validateInventoryProductPayload(payload) {
  if (!payload.name) {
    throw httpError(400, "El nombre del producto es obligatorio.");
  }

  if (
    !["Gimnasio", "Restaurante", "Tienda", "Suplementos", "General"].includes(
      payload.area
    )
  ) {
    throw httpError(400, "El area del producto no es valida.");
  }

  if (!payload.category) {
    throw httpError(400, "La categoria del producto es obligatoria.");
  }

  if (
    ![
      "Insumo",
      "Producto de venta",
      "Servicio",
      "Empaque",
      "Suministro interno",
    ].includes(payload.itemKind)
  ) {
    throw httpError(400, "La clasificacion del producto no es valida.");
  }

  if (!payload.unitName) {
    throw httpError(400, "La unidad del producto es obligatoria.");
  }

  if (payload.itemKind === "Servicio" && payload.tracksStock) {
    throw httpError(400, "Un servicio no puede manejar stock.");
  }
}

function validateInventoryStockMovementPayload(payload) {
  if (!payload.movementDate) {
    throw httpError(400, "La fecha del movimiento es obligatoria.");
  }

  if (
    !["entrada", "salida", "ajuste_positivo", "ajuste_negativo"].includes(
      payload.movementType
    )
  ) {
    throw httpError(400, "El tipo de movimiento de stock no es valido.");
  }

  if (!Number.isFinite(payload.quantity) || !(payload.quantity > 0)) {
    throw httpError(400, "La cantidad del movimiento debe ser mayor que cero.");
  }
}

function validateBusinessProductPayload(payload) {
  if (!payload.name) {
    throw httpError(400, "El nombre del producto o servicio es obligatorio.");
  }

  if (!["Gimnasio", "Restaurante"].includes(payload.businessLine)) {
    throw httpError(400, "La linea del producto o servicio no es valida.");
  }

  if (!payload.category) {
    throw httpError(400, "La categoria o familia comercial es obligatoria.");
  }

  if (!(payload.defaultAmount >= 0)) {
    throw httpError(400, "El valor sugerido del producto o servicio no es valido.");
  }

  if (payload.directInventoryProductId > 0 && !(payload.directInventoryQuantity > 0)) {
    throw httpError(
      400,
      "Si enlazas un insumo o producto directo, la cantidad por venta debe ser mayor que cero."
    );
  }
}

function validateBusinessProductComponentPayload(payload) {
  if (!(payload.inventoryProductId > 0)) {
    throw httpError(400, "Selecciona el insumo del inventario que hace parte de la receta.");
  }

  if (!Number.isFinite(payload.quantity) || !(payload.quantity > 0)) {
    throw httpError(400, "La cantidad del insumo debe ser mayor que cero.");
  }
}

function validateSalesComboRulePayload(payload, options = {}) {
  const requireSingleTarget = Boolean(options.requireSingleTarget);
  const targetIds = payload.targetBusinessProductIds?.length
    ? payload.targetBusinessProductIds
    : payload.targetBusinessProductId > 0
      ? [payload.targetBusinessProductId]
      : [];

  if (!payload.name) {
    throw httpError(400, "El nombre de la regla de combo es obligatorio.");
  }

  if (!["Gimnasio", "Restaurante"].includes(payload.businessLine)) {
    throw httpError(400, "La linea de la regla de combo no es valida.");
  }

  if (!(payload.triggerBusinessProductId > 0)) {
    throw httpError(
      400,
      "Selecciona el producto o servicio que activa el combo."
    );
  }

  if (!targetIds.length) {
    throw httpError(
      400,
      "Selecciona el producto o servicio al que se aplicara el precio promocional."
    );
  }

  if (requireSingleTarget && targetIds.length !== 1) {
    throw httpError(
      400,
      "Para editar una regla debes seleccionar un solo producto objetivo."
    );
  }

  if (
    targetIds.includes(payload.triggerBusinessProductId) &&
    targetIds.length > 1
  ) {
    throw httpError(
      400,
      "Para un paquete del mismo producto, selecciona unicamente ese producto como objetivo."
    );
  }

  const isSameProductBundle =
    targetIds.length === 1 &&
    targetIds[0] === payload.triggerBusinessProductId;

  if (isSameProductBundle && payload.maxTargetUnitsPerTrigger < 2) {
    throw httpError(
      400,
      "Un paquete del mismo producto debe tener al menos 2 unidades."
    );
  }

  if (!Number.isFinite(payload.targetUnitPrice) || !(payload.targetUnitPrice > 0)) {
    throw httpError(400, "El precio promocional debe ser mayor que cero.");
  }

  if (
    !Number.isInteger(payload.maxTargetUnitsPerTrigger) ||
    !(payload.maxTargetUnitsPerTrigger > 0)
  ) {
    throw httpError(
      400,
      "La cantidad de unidades en combo por cada activador debe ser un entero mayor que cero."
    );
  }
}

function normalizeMovementPayload(body) {
  const fecha = String(body.fecha || "").trim();
  const [ano, mesNumero] = fecha.split("-").map(Number);
  const valorTotal = Number(body.valorTotal || 0);
  const abono = Number(body.abono || 0);
  const saldoPendiente = Math.max(valorTotal - abono, 0);
  const tipo = String(body.tipo || "").trim();
  const estadoPago = derivePaymentStatus(valorTotal, abono);
  const inventoryProductId = Number(body.inventoryProductId || 0);
  const inventoryQuantity = Math.max(Number(body.inventoryQuantity || 0), 0);
  const businessProductId = Number(body.businessProductId || 0);
  const inventoryEffect =
    String(body.inventoryEffect || "ninguno").trim() || "ninguno";

  return {
    linea: String(body.linea || "").trim(),
    fecha,
    tipo,
    categoria: String(body.categoria || "").trim(),
    cliente: String(body.cliente || "").trim(),
    descripcion: String(body.descripcion || "").trim(),
    estadoPago,
    medioPago: String(body.medioPago || "").trim(),
    valorTotal,
    abono,
    saldoPendiente,
    flujoNeto: tipo === "Ingreso" ? abono : abono * -1,
    ano,
    mesNumero,
    mesNombre: monthNames[(mesNumero || 1) - 1] || "",
    observaciones: String(body.observaciones || "").trim(),
    justificacionEdicion: String(body.justificacionEdicion || "").trim(),
    businessProductId: Number.isInteger(businessProductId)
      ? businessProductId
      : 0,
    inventoryProductId: Number.isInteger(inventoryProductId)
      ? inventoryProductId
      : 0,
    inventoryQuantity,
    inventoryEffect,
  };
}

function normalizePromotionRegistrationPayload(body) {
  return {
    clientId: Number(body.clientId || 0),
    paymentDate: normalizeDateOnly(body.paymentDate),
    paymentMethod: String(body.paymentMethod || "").trim(),
    notes: String(body.notes || "").trim(),
  };
}

function validatePromotionRegistrationPayload(payload) {
  if (!Number.isInteger(payload.clientId) || payload.clientId <= 0) {
    throw httpError(400, "Selecciona la persona que pagó la promoción.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.paymentDate)) {
    throw httpError(400, "Selecciona una fecha de pago válida.");
  }
  if (payload.paymentDate > getCurrentIsoDateInBogota()) {
    throw httpError(400, "La fecha del pago no puede estar en el futuro.");
  }
  if (!payload.paymentMethod) {
    throw httpError(400, "Selecciona la caja donde ingresó el pago.");
  }
  if (payload.notes.length > 500) {
    throw httpError(400, "Las observaciones no pueden superar 500 caracteres.");
  }
}

function normalizeMerchandiseOrderPayload(body) {
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const items = rawItems.map((item) => ({
    businessProductId: Number(item.businessProductId || 0),
    inventoryProductId: Number(item.inventoryProductId || 0),
    size: String(item.size || "").trim(),
    color: String(item.color || "").trim(),
    quantity: Number(item.quantity || 0),
    extraStockQuantity: Number(item.extraStockQuantity || 0),
    unitPrice: Number(item.unitPrice || 0),
  }));
  const totalAmount = Number(
    items
      .reduce(
        (sum, item) => sum + item.quantity * item.unitPrice,
        0
      )
      .toFixed(2)
  );

  return {
    clientId: Number(body.clientId || 0),
    orderDate: normalizeDateOnly(body.orderDate),
    expectedDate: normalizeDateOnly(body.expectedDate),
    paymentMethod: String(body.paymentMethod || "").trim(),
    initialPayment: Number(body.initialPayment || 0),
    notes: String(body.notes || "").trim(),
    totalAmount,
    items,
  };
}

function validateMerchandiseOrderPayload(payload) {
  if (!Number.isInteger(payload.clientId) || payload.clientId <= 0) {
    throw httpError(400, "Selecciona el cliente que realizo el pedido.");
  }
  if (!payload.orderDate) {
    throw httpError(400, "La fecha del pedido es obligatoria.");
  }
  if (!payload.paymentMethod) {
    throw httpError(400, "Selecciona la caja para registrar el abono.");
  }
  if (!payload.items.length) {
    throw httpError(400, "Agrega al menos una prenda al pedido.");
  }
  payload.items.forEach((item, index) => {
    if (
      (!Number.isInteger(item.businessProductId) ||
        item.businessProductId <= 0) &&
      (!Number.isInteger(item.inventoryProductId) ||
        item.inventoryProductId <= 0)
    ) {
      throw httpError(
        400,
        `Selecciona un producto valido en la prenda ${index + 1}.`
      );
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw httpError(
        400,
        `La cantidad del cliente en la prenda ${index + 1} debe ser un entero mayor que cero.`
      );
    }
    if (
      !Number.isInteger(item.extraStockQuantity) ||
      item.extraStockQuantity < 0
    ) {
      throw httpError(
        400,
        `La cantidad adicional de inventario en la prenda ${index + 1} no es valida.`
      );
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice <= 0) {
      throw httpError(
        400,
        `El precio unitario de la prenda ${index + 1} debe ser mayor que cero.`
      );
    }
  });
  if (!(payload.totalAmount > 0)) {
    throw httpError(400, "El valor total del pedido debe ser mayor que cero.");
  }
  if (
    !Number.isFinite(payload.initialPayment) ||
    payload.initialPayment < 0 ||
    payload.initialPayment > payload.totalAmount
  ) {
    throw httpError(
      400,
      "El abono inicial no puede ser negativo ni superar el total del pedido."
    );
  }
}

function derivePaymentStatus(valorTotal, abono) {
  const total = Number(valorTotal || 0);
  const paid = Number(abono || 0);

  if (!(total > 0)) {
    return "";
  }

  if (paid <= 0) {
    return "Pendiente";
  }

  if (paid >= total) {
    return "Pagado";
  }

  return "Parcial";
}

function normalizeCollectionPayload(body) {
  return {
    collectionDate: String(body.collectionDate || "").trim(),
    amount: Number(body.amount || 0),
    paymentMethod: String(body.paymentMethod || "").trim(),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeBoxTransferPayload(body) {
  return {
    transferDate: String(body.transferDate || "").trim(),
    sourcePaymentMethod: String(body.sourcePaymentMethod || "").trim(),
    targetPaymentMethod: String(body.targetPaymentMethod || "").trim(),
    amount: Number(body.amount || 0),
    notes: String(body.notes || "").trim(),
  };
}

function normalizeExcelImportPayload(body) {
  return {
    fileName: String(body.fileName || "").trim(),
    fileDataBase64: String(body.fileDataBase64 || "").trim(),
    importLists: body.importLists !== false,
    importMovements: body.importMovements !== false,
    importClients: body.importClients !== false,
  };
}

function normalizeWodBusterFetchPayload(body) {
  return {
    fromDate: normalizeDateOnly(body.fromDate),
    toDate: normalizeDateOnly(body.toDate),
  };
}

function normalizeWodBusterReviewPayload(body) {
  const paidAmount = Number(body.paidAmount);
  return {
    clientId: Number(body.clientId || 0),
    clientName: String(body.clientName || "").trim(),
    category: String(body.category || "").trim(),
    paidAmount: Number.isFinite(paidAmount)
      ? Number(paidAmount.toFixed(2))
      : Number.NaN,
    paymentMethod: String(body.paymentMethod || "").trim(),
    description: String(body.description || "").trim(),
    notes: String(body.notes || "").trim(),
  };
}

async function fetchWodBusterPaymentsForRequest(payload) {
  try {
    return await fetchWodBusterPayments(payload);
  } catch (error) {
    error.expose = true;
    throw error;
  }
}

function validateWodBusterFetchPayload(payload) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.fromDate)) {
    throw httpError(400, "Selecciona la fecha inicial de WodBuster.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.toDate)) {
    throw httpError(400, "Selecciona la fecha final de WodBuster.");
  }

  const fromDate = new Date(`${payload.fromDate}T00:00:00-05:00`);
  const toDate = new Date(`${payload.toDate}T23:59:59-05:00`);
  if (toDate < fromDate) {
    throw httpError(400, "La fecha final no puede ser anterior a la inicial.");
  }
  if (toDate.getTime() - fromDate.getTime() > 366 * 24 * 60 * 60 * 1000) {
    throw httpError(400, "Consulta como máximo 366 días por sincronización.");
  }

}

async function stageWodBusterPayments(payments, userId) {
  return withClient(async (client) => {
    await client.query("begin");

    try {
      const externalKeys = [
        ...new Set(payments.map((payment) => payment.externalKey).filter(Boolean)),
      ];
      const existingResult = externalKeys.length
        ? await client.query(
            `
              select external_key
              from wodbuster_payment_imports
              where external_key = any($1::text[])
            `,
            [externalKeys]
          )
        : { rows: [] };
      const existingKeys = new Set(
        existingResult.rows.map((row) => row.external_key)
      );
      const report = {
        downloaded: payments.length,
        newRecords: 0,
        alreadyKnown: 0,
        pendingReview: 0,
        matchedExisting: 0,
        reversals: 0,
        invalid: 0,
      };

      for (const payment of payments) {
        const discoveredStatus = payment.importable
          ? "pending_review"
          : Number(payment.amount) < 0
            ? "reversal"
            : "skipped";
        const wasKnown = existingKeys.has(payment.externalKey);
        const upsertResult = await client.query(
          `
            insert into wodbuster_payment_imports (
              external_key,
              external_payment_id,
              status,
              paid_at,
              amount,
              payment_method_raw,
              client_name_raw,
              client_document_raw,
              client_email_raw,
              client_phone_raw,
              concept_raw,
              issue,
              raw_payload,
              fetched_by_user_id
            )
            values (
              $1, $2, $3, $4, $5, $6, $7, $8,
              $9, $10, $11, $12, $13::jsonb, $14
            )
            on conflict (external_key) do update
            set
              external_payment_id = excluded.external_payment_id,
              paid_at = case
                when wodbuster_payment_imports.status = 'imported'
                  then wodbuster_payment_imports.paid_at
                else excluded.paid_at
              end,
              amount = case
                when wodbuster_payment_imports.status = 'imported'
                  then wodbuster_payment_imports.amount
                else excluded.amount
              end,
              payment_method_raw = excluded.payment_method_raw,
              client_name_raw = excluded.client_name_raw,
              client_document_raw = excluded.client_document_raw,
              client_email_raw = excluded.client_email_raw,
              client_phone_raw = excluded.client_phone_raw,
              concept_raw = excluded.concept_raw,
              issue = excluded.issue,
              raw_payload = excluded.raw_payload,
              status = case
                when wodbuster_payment_imports.status in ('imported', 'dismissed')
                  then wodbuster_payment_imports.status
                else excluded.status
              end,
              updated_at = now()
            returning status
          `,
          [
            payment.externalKey,
            payment.externalId || null,
            discoveredStatus,
            payment.paidAt || null,
            payment.amount,
            payment.paymentMethod || "",
            payment.clientName || "",
            payment.documentNumber || "",
            payment.email || "",
            payment.phone || "",
            payment.concept || payment.conceptType || "",
            payment.issue || "",
            JSON.stringify(payment.raw || {}),
            userId,
          ]
        );
        let currentStatus = upsertResult.rows[0]?.status || discoveredStatus;

        if (currentStatus === "pending_review") {
          const automaticMatch = await findAutomaticWodBusterMovementMatch(
            client,
            payment
          );
          if (automaticMatch) {
            await client.query(
              `
                update wodbuster_payment_imports
                set
                  status = 'imported',
                  movement_id = $2,
                  reviewed_by_user_id = $3,
                  reviewed_at = now(),
                  admin_notes = $4,
                  updated_at = now()
                where external_key = $1
              `,
              [
                payment.externalKey,
                automaticMatch.id,
                userId,
                `Cruce automático con movimiento #${automaticMatch.id}.`,
              ]
            );
            currentStatus = "imported";
            report.matchedExisting += 1;
          }
        }

        if (wasKnown) {
          report.alreadyKnown += 1;
        } else {
          report.newRecords += 1;
          existingKeys.add(payment.externalKey);
        }
        if (currentStatus === "pending_review") {
          report.pendingReview += 1;
        }
        if (currentStatus === "reversal") {
          report.reversals += 1;
        }
        if (currentStatus === "skipped") {
          report.invalid += 1;
        }
      }

      await client.query("commit");
      return report;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function findAutomaticWodBusterMovementMatch(client, payment) {
  const paymentDate =
    payment.paidAt instanceof Date
      ? formatDateInBogota(payment.paidAt)
      : normalizeDateOnly(payment.paidAt);
  const amount = Number(payment.amount || 0);
  if (!paymentDate || !(amount > 0)) {
    return null;
  }

  const documentNumber = normalizeWodBusterIdentifier(payment.documentNumber);
  const email = String(payment.email || "").trim().toLowerCase();
  const rawClientName = String(payment.clientName || "").trim();
  const clientsResult = await client.query(
    `
      select full_name, alias
      from clients
      where is_active = true
        and is_client = true
        and (
          ($1 <> '' and regexp_replace(coalesce(document_number, ''), '[^0-9]', '', 'g') = $1)
          or ($2 <> '' and lower(trim(coalesce(email, ''))) = $2)
          or ($3 <> '' and lower(trim(full_name)) = lower(trim($3)))
          or ($3 <> '' and lower(trim(coalesce(alias, ''))) = lower(trim($3)))
        )
      limit 5
    `,
    [documentNumber, email, rawClientName]
  );
  const clientNameKeys = new Set(
    [
      rawClientName,
      ...clientsResult.rows.flatMap((row) => [row.full_name, row.alias]),
    ]
      .map((value) => normalizeComparableText(value))
      .filter(Boolean)
  );
  if (!clientNameKeys.size) {
    return null;
  }

  const candidatesResult = await client.query(
    `
      select m.*
      from movements m
      where m.business_line = 'Gimnasio'
        and m.voided_at is null
        and m.movement_type = 'Ingreso'
        and m.movement_date = $1
        and coalesce(m.source_system, 'manual') <> 'wodbuster'
        and (
          abs(m.paid_amount - $2::numeric) <= 0.01
          or (
            m.payment_status = 'Pagado'
            and abs(m.total_amount - $2::numeric) <= 0.01
          )
        )
        and not exists (
          select 1
          from wodbuster_payment_imports linked_wp
          where linked_wp.movement_id = m.id
        )
      order by m.updated_at desc, m.id desc
      limit 20
      for update of m skip locked
    `,
    [paymentDate, amount]
  );
  const exactMatches = candidatesResult.rows.filter((row) =>
    clientNameKeys.has(normalizeComparableText(row.client_name))
  );
  return exactMatches.length === 1 ? exactMatches[0] : null;
}

async function registerWodBusterPayment(paymentId, reviewPayload, userId) {
  return withClient(async (client) => {
    await client.query("begin");

    try {
      const paymentResult = await client.query(
        `
          select *
          from wodbuster_payment_imports
          where id = $1
          for update
        `,
        [paymentId]
      );
      const payment = paymentResult.rows[0];
      if (!payment) {
        throw httpError(404, "El pago de WodBuster ya no existe.");
      }
      if (payment.status !== "pending_review") {
        throw httpError(409, "Este pago ya fue gestionado o no se puede registrar.");
      }

      const totalAmount = Number(payment.amount || 0);
      if (!(totalAmount > 0)) {
        throw httpError(400, "El pago no tiene un valor positivo para registrar.");
      }
      if (
        !Number.isFinite(reviewPayload.paidAmount) ||
        reviewPayload.paidAmount < 0 ||
        reviewPayload.paidAmount > totalAmount
      ) {
        throw httpError(
          400,
          "El abono real debe estar entre cero y el valor informado por WodBuster."
        );
      }

      let selectedClient = null;
      if (Number.isInteger(reviewPayload.clientId) && reviewPayload.clientId > 0) {
        const clientResult = await client.query(
          `
            select *
            from clients
            where id = $1
              and is_active = true
              and is_client = true
          `,
          [reviewPayload.clientId]
        );
        selectedClient = clientResult.rows[0] || null;
        if (!selectedClient) {
          throw httpError(400, "El cliente seleccionado ya no está activo.");
        }
      }

      const balanceDue = Number(
        (totalAmount - reviewPayload.paidAmount).toFixed(2)
      );
      if (balanceDue > 0 && !selectedClient) {
        throw httpError(
          400,
          "Selecciona un cliente registrado para dejar el pago pendiente o parcial."
        );
      }

      await validateWodBusterMovementMappings(
        client,
        reviewPayload.category,
        reviewPayload.paymentMethod
      );
      const movementPayload = normalizeMovementPayload({
        linea: "Gimnasio",
        fecha:
          payment.paid_at instanceof Date
            ? formatDateInBogota(payment.paid_at)
            : normalizeDateOnly(payment.paid_at),
        tipo: "Ingreso",
        categoria: reviewPayload.category,
        cliente:
          selectedClient?.full_name ||
          reviewPayload.clientName ||
          payment.client_name_raw ||
          "",
        descripcion:
          reviewPayload.description || payment.concept_raw || "Pago WodBuster",
        medioPago: reviewPayload.paymentMethod,
        valorTotal: totalAmount,
        abono: reviewPayload.paidAmount,
        observaciones: buildWodBusterMovementNotes(payment, reviewPayload.notes),
        businessProductId: 0,
        inventoryProductId: 0,
        inventoryQuantity: 0,
        inventoryEffect: "ninguno",
      });
      validateMovementPayload(movementPayload);

      const movementResult = await client.query(
        `
          insert into movements (
            business_line,
            movement_date,
            movement_type,
            category,
            business_product_id,
            client_name,
            description,
            payment_status,
            payment_method,
            total_amount,
            paid_amount,
            balance_due,
            cash_flow,
            inventory_product_id,
            inventory_quantity,
            inventory_effect,
            year,
            month_number,
            month_name,
            notes,
            source_system,
            external_reference,
            registered_by_user_id
          )
          values (
            $1, $2, $3, $4, null, $5, $6, $7, $8, $9, $10,
            $11, $12, null, 0, 'ninguno', $13, $14, $15, $16,
            'wodbuster', $17, $18
          )
          returning *
        `,
        [
          movementPayload.linea,
          movementPayload.fecha,
          movementPayload.tipo,
          movementPayload.categoria,
          movementPayload.cliente,
          movementPayload.descripcion,
          movementPayload.estadoPago,
          movementPayload.medioPago,
          movementPayload.valorTotal,
          movementPayload.abono,
          movementPayload.saldoPendiente,
          movementPayload.flujoNeto,
          movementPayload.ano,
          movementPayload.mesNumero,
          movementPayload.mesNombre,
          movementPayload.observaciones,
          payment.external_key,
          userId,
        ]
      );

      await client.query(
        `
          update wodbuster_payment_imports
          set
            status = 'imported',
            movement_id = $2,
            reviewed_by_user_id = $3,
            reviewed_at = now(),
            admin_notes = $4,
            updated_at = now()
          where id = $1
        `,
        [paymentId, movementResult.rows[0].id, userId, reviewPayload.notes]
      );

      await client.query("commit");
      return mapMovementRow(movementResult.rows[0]);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function matchWodBusterPaymentToMovement(
  paymentId,
  movementId,
  notes,
  userId
) {
  return withClient(async (client) => {
    await client.query("begin");

    try {
      const paymentResult = await client.query(
        `
          select *
          from wodbuster_payment_imports
          where id = $1
          for update
        `,
        [paymentId]
      );
      const payment = paymentResult.rows[0];
      if (!payment) {
        throw httpError(404, "El pago de WodBuster ya no existe.");
      }
      if (payment.status !== "pending_review") {
        throw httpError(409, "Este pago ya fue gestionado o no se puede cruzar.");
      }

      const movementResult = await client.query(
        `
          select
            m.*,
            coalesce(nullif(u.full_name, ''), u.username) as registered_by_name,
            u.username as registered_by_username
          from movements m
          left join app_users u
            on u.id = m.registered_by_user_id
          where m.id = $1 and m.voided_at is null
          for update of m
        `,
        [movementId]
      );
      const movement = movementResult.rows[0];
      if (!movement) {
        throw httpError(404, "La transacción seleccionada ya no existe.");
      }
      if (
        movement.business_line !== "Gimnasio" ||
        movement.movement_type !== "Ingreso"
      ) {
        throw httpError(
          400,
          "Solo puedes cruzar el pago con un ingreso de la línea Gimnasio."
        );
      }

      const paymentAmount = Number(payment.amount || 0);
      const amountMatches =
        Math.abs(Number(movement.paid_amount || 0) - paymentAmount) <= 0.01 ||
        (movement.payment_status === "Pagado" &&
          Math.abs(Number(movement.total_amount || 0) - paymentAmount) <= 0.01);
      if (!amountMatches) {
        throw httpError(
          400,
          "El valor recibido en WodBuster no coincide con el pago de esa transacción."
        );
      }

      const paymentDate =
        payment.paid_at instanceof Date
          ? formatDateInBogota(payment.paid_at)
          : normalizeDateOnly(payment.paid_at);
      const paymentTime = new Date(`${paymentDate}T12:00:00-05:00`).getTime();
      const movementTime = new Date(
        `${normalizeDateOnly(movement.movement_date)}T12:00:00-05:00`
      ).getTime();
      const dateDistance = Math.abs(paymentTime - movementTime) / 86400000;
      if (!Number.isFinite(dateDistance) || dateDistance > 7) {
        throw httpError(
          400,
          "La transacción seleccionada está a más de siete días del pago de WodBuster."
        );
      }

      const linkedResult = await client.query(
        `
          select id
          from wodbuster_payment_imports
          where movement_id = $1
            and id <> $2
          limit 1
        `,
        [movementId, paymentId]
      );
      if (linkedResult.rows.length) {
        throw httpError(
          409,
          "Esa transacción ya está cruzada con otro pago de WodBuster."
        );
      }

      await client.query(
        `
          update wodbuster_payment_imports
          set
            status = 'imported',
            movement_id = $2,
            reviewed_by_user_id = $3,
            reviewed_at = now(),
            admin_notes = $4,
            updated_at = now()
          where id = $1
        `,
        [
          paymentId,
          movementId,
          userId,
          notes || `Cruce confirmado con movimiento #${movementId}.`,
        ]
      );

      await client.query("commit");
      return mapMovementRow(movement);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function setWodBusterPaymentReviewStatus(paymentId, options) {
  const result = await query(
    `
      update wodbuster_payment_imports
      set
        status = $3,
        movement_id = case when $6::boolean then null else movement_id end,
        reviewed_by_user_id = $4,
        reviewed_at = case when $4::bigint is null then null else now() end,
        admin_notes = $5,
        updated_at = now()
      where id = $1
        and status = $2
      returning id
    `,
    [
      paymentId,
      options.fromStatus,
      options.toStatus,
      options.userId,
      options.notes || "",
      Boolean(options.clearMovement),
    ]
  );
  if (!result.rows[0]) {
    throw httpError(409, "El pago ya cambió de estado. Recarga los datos.");
  }
}

async function validateWodBusterMovementMappings(client, category, paymentMethod) {
  if (!category) {
    throw httpError(400, "Selecciona la categoría del movimiento.");
  }
  if (!paymentMethod) {
    throw httpError(400, "Selecciona la caja o medio de pago.");
  }

  const result = await client.query(
    `
      select group_name, value
      from catalog_items
      where is_active = true
        and (
          (group_name = 'gimnasioCategorias' and value = $1) or
          (group_name = 'mediosPago' and value = $2)
        )
    `,
    [category, paymentMethod]
  );
  if (
    !result.rows.some(
      (row) => row.group_name === "gimnasioCategorias" && row.value === category
    )
  ) {
    throw httpError(400, "La categoría seleccionada ya no está activa.");
  }
  if (
    !result.rows.some(
      (row) => row.group_name === "mediosPago" && row.value === paymentMethod
    )
  ) {
    throw httpError(400, "La caja seleccionada ya no está activa.");
  }
}

function buildWodBusterClientState(rows) {
  const state = {
    byDocument: new Map(),
    byEmail: new Map(),
    byName: new Map(),
  };
  rows.forEach((row) => addWodBusterClientToState(state, row));
  return state;
}

function addWodBusterClientToState(state, row) {
  if (row.is_active === false || row.is_client === false) {
    return;
  }

  const documentKey = normalizeWodBusterIdentifier(row.document_number);
  const emailKey = String(row.email || "").trim().toLowerCase();
  const nameKeys = [row.full_name, row.alias]
    .map((value) => normalizeComparableText(value))
    .filter(Boolean);

  if (documentKey) {
    state.byDocument.set(documentKey, row);
  }
  if (emailKey) {
    state.byEmail.set(emailKey, row);
  }
  nameKeys.forEach((key) => state.byName.set(key, row));
}

function findWodBusterClientMatch(state, payment) {
  const documentKey = normalizeWodBusterIdentifier(
    payment.client_document_raw || payment.documentNumber
  );
  const emailKey = String(
    payment.client_email_raw || payment.email || ""
  ).trim().toLowerCase();
  const nameKeys = [
    payment.client_name_raw,
    payment.clientName,
    payment.fullName,
    payment.displayName,
  ]
    .map((value) => normalizeComparableText(value))
    .filter(Boolean);

  return (
    (documentKey && state.byDocument.get(documentKey)) ||
    (emailKey && state.byEmail.get(emailKey)) ||
    nameKeys.map((key) => state.byName.get(key)).find(Boolean) ||
    null
  );
}

function buildWodBusterMovementNotes(payment, adminNotes = "") {
  const details = ["Importado desde WodBuster."];
  if (payment.external_payment_id) {
    details.push(`Referencia: ${payment.external_payment_id}.`);
  }
  if (payment.payment_method_raw) {
    details.push(`Forma original: ${payment.payment_method_raw}.`);
  }
  if (adminNotes) {
    details.push(`Revisión: ${adminNotes}`);
  }
  return details.join(" ");
}

function normalizeWodBusterIdentifier(value) {
  return String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();
}

function normalizeUsersClientsImportPayload(body) {
  return {
    fileName: String(body.fileName || "").trim(),
    fileDataBase64: String(body.fileDataBase64 || "").trim(),
    password: String(body.password || ""),
  };
}

function normalizeAccountingDocumentPayload(body) {
  return {
    accountingDate: String(body.accountingDate || "").trim(),
    businessLine: String(body.businessLine || "").trim(),
    documentArea: String(body.documentArea || "").trim(),
    documentType: String(body.documentType || "").trim(),
    reference: String(body.reference || "").trim(),
    notes: String(body.notes || "").trim(),
    originalName: String(body.originalName || "").trim(),
    mimeType: String(body.mimeType || "").trim(),
    fileSize: Number(body.fileSize || 0),
    fileDataBase64: String(body.fileDataBase64 || "").trim(),
  };
}

function normalizeProgrammingAthletePayload(body) {
  return {
    fullName: String(body.fullName || "").trim(),
    documentNumber: String(body.documentNumber || "").trim(),
    birthDate: normalizeDateOnly(body.birthDate),
    phone: String(body.phone || "").trim(),
    email: String(body.email || "").trim(),
    emergencyContactName: String(body.emergencyContactName || "").trim(),
    emergencyContactPhone: String(body.emergencyContactPhone || "").trim(),
    medicalNotes: String(body.medicalNotes || "").trim(),
    athleteNotes: String(body.athleteNotes || "").trim(),
  };
}

function normalizeProgrammingExercisePayload(body) {
  return {
    name: String(body.name || "").trim(),
    family: String(body.family || "").trim(),
    category: String(body.category || "").trim(),
    primaryMuscle: String(body.primaryMuscle || "").trim(),
    movementPattern: String(body.movementPattern || "").trim(),
    equipment: String(body.equipment || "").trim(),
    coachingNotes: String(body.coachingNotes || "").trim(),
  };
}

function normalizeClassProgramPayload(body) {
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const sport = String(body.sport || "").trim() || null;

  return {
    classDate: String(body.classDate || "").trim(),
    sport,
    title: String(body.title || "").trim(),
    classGroup: String(body.classGroup || "").trim(),
    focusArea: String(body.focusArea || "").trim(),
    methodId: Number(body.methodId || 0),
    durationMinutes: Number(body.durationMinutes || 0),
    objective: String(body.objective || "").trim(),
    generalNotes: String(body.generalNotes || "").trim(),
    items: rawItems.map((item, index) => ({
      sortOrder: index + 1,
      sportPlan: normalizeSportPlan(item?.sportPlan, sport),
      blockName: String(item?.blockName || "").trim(),
      exerciseId: Number(item?.exerciseId || 0),
      methodId: item?.methodId ? Number(item.methodId) : null,
      prescription: String(item?.prescription || "").trim(),
      repetitionText: String(item?.repetitionText || "").trim(),
      weightText: String(item?.weightText || "").trim(),
      conditionNotes: String(item?.conditionNotes || "").trim(),
      coachNotes: String(item?.coachNotes || "").trim(),
    })),
  };
}

function normalizeSportPlan(raw, sport) {
  try { return hyroxPlan.plan(raw, sport); }
  catch (error) { throw httpError(400, error.message); }
}

function normalizeProgrammingEnrollmentPayload(body) {
  return {
    athleteId: Number(body.athleteId || 0),
  };
}

function normalizeProgrammingEnrollmentResultsPayload(body) {
  const rawResults = Array.isArray(body.results) ? body.results : [];

  return {
    generalNotes: String(body.generalNotes || "").trim(),
    results: rawResults.map((item) => ({
      itemSortOrder: Number(item?.itemSortOrder || 0),
      resultWeightText: String(item?.resultWeightText || "").trim(),
      resultTimeText: String(item?.resultTimeText || "").trim(),
      resultNotes: String(item?.resultNotes || "").trim(),
    })),
  };
}

function validateProgrammingExercisePayload(payload) {
  if (!payload.name) {
    throw httpError(400, "El nombre del ejercicio es obligatorio.");
  }

  if (!programmingExerciseFamilies.has(payload.family)) {
    throw httpError(400, "La familia del ejercicio no es valida.");
  }

  if (!payload.category) {
    throw httpError(400, "La categoría del ejercicio es obligatoria.");
  }

  if (!payload.primaryMuscle) {
    throw httpError(400, "El músculo principal es obligatorio.");
  }
}

function validateClassProgramPayload(payload) {
  if (payload.sport !== null && !["HYROX", "Fútbol"].includes(payload.sport)) {
    throw httpError(400, "Selecciona un público válido para la clase.");
  }
  if (!payload.classDate) {
    throw httpError(400, "La fecha de la clase es obligatoria.");
  }

  if (!payload.title) {
    throw httpError(400, "El nombre de la clase es obligatorio.");
  }

  if (!Number.isInteger(payload.methodId) || payload.methodId <= 0) {
    throw httpError(400, "Selecciona un método principal válido.");
  }

  if (
    !Number.isInteger(payload.durationMinutes) ||
    payload.durationMinutes <= 0 ||
    payload.durationMinutes > 240
  ) {
    throw httpError(400, "La duración debe estar entre 1 y 240 minutos.");
  }

  if (!Array.isArray(payload.items) || !payload.items.length) {
    throw httpError(400, "Agrega al menos un ejercicio a la clase.");
  }

  payload.items.forEach((item, index) => {
    if (!item.blockName) {
      throw httpError(
        400,
        `El bloque del ejercicio ${index + 1} es obligatorio.`
      );
    }

    if (!Number.isInteger(item.exerciseId) || item.exerciseId <= 0) {
      throw httpError(
        400,
        `Selecciona un ejercicio válido en la fila ${index + 1}.`
      );
    }

    if (item.methodId !== null && (!Number.isInteger(item.methodId) || item.methodId <= 0)) {
      throw httpError(
        400,
        `El método puntual del ejercicio ${index + 1} no es válido.`
      );
    }

    if (!item.prescription) {
      throw httpError(
        400,
        `La dosificación del ejercicio ${index + 1} es obligatoria.`
      );
    }
  });
}

function validateProgrammingAthletePayload(payload) {
  if (!payload.fullName) {
    throw httpError(400, "El nombre del atleta es obligatorio.");
  }

  if (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) {
    throw httpError(400, "El correo del atleta no es valido.");
  }
}

function validateProgrammingEnrollmentPayload(payload) {
  if (!Number.isInteger(payload.athleteId) || payload.athleteId <= 0) {
    throw httpError(400, "Selecciona un atleta válido para inscribir.");
  }
}

function validateProgrammingEnrollmentResultsPayload(payload) {
  if (!Array.isArray(payload.results)) {
    throw httpError(400, "Los resultados de la clase no tienen un formato válido.");
  }

  payload.results.forEach((item, index) => {
    if (!Number.isInteger(item.itemSortOrder) || item.itemSortOrder <= 0) {
      throw httpError(
        400,
        `La fila de resultado ${index + 1} no está asociada a un ejercicio válido.`
      );
    }
  });
}

function validateMovementPayload(payload, options = {}) {
  if (!["Gimnasio", "Restaurante"].includes(payload.linea)) {
    throw httpError(400, "Linea de negocio invalida.");
  }

  if (!payload.fecha) {
    throw httpError(400, "La fecha es obligatoria.");
  }

  if (!["Ingreso", "Gasto", "Costo"].includes(payload.tipo)) {
    throw httpError(400, "Tipo de movimiento invalido.");
  }

  if (!payload.categoria) {
    throw httpError(400, "La categoria es obligatoria.");
  }

  if (!payload.medioPago) {
    throw httpError(400, "El medio de pago es obligatorio.");
  }

  if (!(payload.valorTotal > 0)) {
    throw httpError(400, "El valor total debe ser mayor a cero.");
  }

  if (payload.businessProductId < 0) {
    throw httpError(400, "El producto o servicio relacionado no es valido.");
  }

  if (payload.abono < 0) {
    throw httpError(400, "El abono no puede ser negativo.");
  }

  if (payload.abono > payload.valorTotal) {
    throw httpError(400, "El abono no puede ser mayor que el valor total.");
  }

  if (
    options.requireIncomeClient &&
    payload.tipo === "Ingreso" &&
    !payload.cliente
  ) {
    throw httpError(400, "Selecciona el cliente antes de guardar la venta.");
  }

  if (payload.saldoPendiente > 0 && !payload.cliente) {
    throw httpError(
      400,
      payload.tipo === "Ingreso"
        ? "Selecciona el cliente antes de guardar una venta con saldo pendiente."
        : "Selecciona el beneficiario o proveedor antes de guardar un saldo pendiente por pagar."
    );
  }

  if (!["ninguno", "entrada", "salida"].includes(payload.inventoryEffect)) {
    throw httpError(400, "El impacto de inventario no es valido.");
  }

  if (payload.inventoryProductId > 0 && payload.inventoryEffect === "ninguno") {
    if (payload.tipo !== "Costo") {
      throw httpError(
        400,
        "El producto sin movimiento de stock solo puede relacionarse con un costo."
      );
    }

    if (!(payload.inventoryQuantity > 0)) {
      throw httpError(400, "La cantidad comprada debe ser mayor que cero.");
    }
  }

  if (!(payload.inventoryProductId > 0) && payload.inventoryQuantity > 0) {
    throw httpError(
      400,
      "Selecciona el producto relacionado con la cantidad comprada."
    );
  }

  if (payload.inventoryEffect !== "ninguno") {
    if (!Number.isInteger(payload.inventoryProductId) || payload.inventoryProductId <= 0) {
      throw httpError(
        400,
        "Selecciona el producto de inventario relacionado con este movimiento."
      );
    }

    if (!(payload.inventoryQuantity > 0)) {
      throw httpError(
        400,
        "La cantidad de inventario debe ser mayor que cero cuando enlazas stock."
      );
    }
  }

  const expectedStatus = derivePaymentStatus(payload.valorTotal, payload.abono);
  if (!["Pagado", "Parcial", "Pendiente"].includes(expectedStatus)) {
    throw httpError(400, "No se pudo calcular el estado de pago del movimiento.");
  }

  if (
    options.requireObservationMinOnEdit &&
    String(payload.observaciones || "").trim().length < 4
  ) {
    throw httpError(
      400,
      "Cuando editas un movimiento, la observacion debe tener al menos 4 caracteres."
    );
  }

  if (payload.estadoPago !== expectedStatus) {
    throw httpError(
      400,
      "El estado de pago no coincide con el valor total y el abono."
    );
  }

  if (
    options.requireEditJustification &&
    String(payload.justificacionEdicion || "").length < 10
  ) {
    throw httpError(
      400,
      "Debes registrar una justificacion de al menos 10 caracteres para editar la transaccion."
    );
  }
}

function validateCollectionPayload(payload) {
  if (!payload.collectionDate) {
    throw httpError(400, "La fecha del cobro es obligatoria.");
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.collectionDate)) {
    throw httpError(400, "La fecha del cobro no tiene un formato valido.");
  }

  if (!Number.isFinite(payload.amount) || !(payload.amount > 0)) {
    throw httpError(400, "El valor del cobro debe ser mayor a cero.");
  }

  if (!payload.paymentMethod) {
    throw httpError(400, "El medio de pago del cobro es obligatorio.");
  }
}

function validateBoxTransferPayload(payload) {
  if (!payload.transferDate) {
    throw httpError(400, "La fecha del movimiento entre cajas es obligatoria.");
  }

  if (!payload.sourcePaymentMethod) {
    throw httpError(400, "Selecciona la caja de origen.");
  }

  if (!payload.targetPaymentMethod) {
    throw httpError(400, "Selecciona la caja de destino.");
  }

  if (payload.sourcePaymentMethod === payload.targetPaymentMethod) {
    throw httpError(400, "La caja de origen y la de destino deben ser diferentes.");
  }

  if (!(payload.amount > 0)) {
    throw httpError(400, "El valor a mover debe ser mayor que cero.");
  }
}

function validateAccountingDocumentPayload(payload) {
  if (!payload.accountingDate) {
    throw httpError(400, "La fecha contable es obligatoria.");
  }

  if (!["Gimnasio", "Restaurante", "General"].includes(payload.businessLine)) {
    throw httpError(400, "La línea del documento no es válida.");
  }

  if (
    !["Venta", "Compra", "Gasto", "Impuesto", "Nomina", "Soporte", "Otro"].includes(
      payload.documentArea
    )
  ) {
    throw httpError(400, "El área del documento no es válida.");
  }

  if (!payload.documentType) {
    throw httpError(400, "El tipo de documento es obligatorio.");
  }

  if (!payload.originalName) {
    throw httpError(400, "Debes seleccionar un archivo.");
  }

  if (!payload.mimeType) {
    throw httpError(400, "El archivo no tiene un formato válido.");
  }

  if (!payload.fileDataBase64) {
    throw httpError(400, "El contenido del archivo es obligatorio.");
  }

  if (!Number.isFinite(payload.fileSize) || !(payload.fileSize > 0)) {
    throw httpError(400, "El tamaño del archivo no es válido.");
  }

  if (payload.fileSize > 8 * 1024 * 1024) {
    throw httpError(400, "El archivo supera el límite de 8 MB.");
  }
}

function validateExcelImportPayload(payload) {
  if (!payload.fileDataBase64) {
    throw httpError(400, "Debes adjuntar el archivo Excel a importar.");
  }

  if (!payload.fileName) {
    throw httpError(400, "El archivo debe conservar su nombre para la trazabilidad.");
  }

  if (!payload.importLists && !payload.importMovements && !payload.importClients) {
    throw httpError(400, "Selecciona al menos un bloque de datos para importar.");
  }
}

function validateUsersClientsImportPayload(payload) {
  if (!payload.fileDataBase64) {
    throw httpError(400, "Debes adjuntar el archivo Excel de usuarios.");
  }

  if (!payload.fileName) {
    throw httpError(
      400,
      "El archivo debe conservar su nombre para la trazabilidad."
    );
  }

  if (!payload.password) {
    throw httpError(400, "Debes escribir la contraseña del archivo.");
  }
}

async function importExcelWorkbook(payload, registeredByUserId) {
  const warnings = [];
  let workbook;

  try {
    const buffer = Buffer.from(payload.fileDataBase64, "base64");
    workbook = XLSX.read(buffer, {
      type: "buffer",
      cellDates: true,
      raw: true,
    });
  } catch (_error) {
    throw httpError(400, "No se pudo leer el archivo Excel. Verifica que sea un .xlsx o .xls válido.");
  }

  const parsedWorkbook = parseWorkbookForImport(workbook, warnings);

  if (
    payload.importMovements &&
    !parsedWorkbook.movements.length &&
    !parsedWorkbook.catalogEntries.length
  ) {
    throw httpError(
      400,
      "No encontré movimientos ni listas utilizables dentro del Excel."
    );
  }

  return withClient(async (client) => {
    await client.query("begin");

    try {
      const catalogState = await loadCatalogState(client);
      const clientState = await loadClientState(client);
      const movementKeys = await loadMovementKeys(client);

      const report = {
        fileName: payload.fileName,
        message: "La carga del Excel terminó correctamente.",
        catalogInserted: 0,
        catalogReactivated: 0,
        movementsInserted: 0,
        movementsSkipped: 0,
        clientsInserted: 0,
        clientsMatched: 0,
        warnings,
      };

      const requiredCatalogEntries = [
        ...(payload.importLists ? parsedWorkbook.catalogEntries : []),
        ...(payload.importMovements
          ? buildCatalogEntriesFromImportedMovements(parsedWorkbook.movements)
          : []),
      ];

      if (requiredCatalogEntries.length) {
        const catalogReport = await upsertCatalogEntries(
          client,
          catalogState,
          requiredCatalogEntries
        );
        report.catalogInserted += catalogReport.inserted;
        report.catalogReactivated += catalogReport.reactivated;
      }

      if (payload.importClients) {
        const clientReport = await createMissingClientsFromImport(
          client,
          clientState,
          parsedWorkbook.clientNames
        );
        report.clientsInserted += clientReport.inserted;
        report.clientsMatched += clientReport.matched;
      }

      if (payload.importMovements) {
        const movementReport = await insertImportedMovements(
          client,
          parsedWorkbook.movements,
          catalogState,
          clientState,
          movementKeys,
          warnings,
          registeredByUserId
        );
        report.movementsInserted += movementReport.inserted;
        report.movementsSkipped += movementReport.skipped;
      }

      await client.query("commit");
      return report;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function importUsersWorkbookClients(payload) {
  let workbook;

  try {
    const encryptedBuffer = Buffer.from(payload.fileDataBase64, "base64");
    const decryptedBuffer = await officeCrypto.decrypt(encryptedBuffer, {
      password: payload.password,
    });
    workbook = XLSX.read(decryptedBuffer, {
      type: "buffer",
      cellDates: true,
      raw: true,
    });
  } catch (_error) {
    throw httpError(
      400,
      "No pude abrir el archivo protegido. Revisa la contraseña y que el Excel sea válido."
    );
  }

  const parsedClients = parseUsersWorkbookClients(workbook);

  if (!parsedClients.length) {
    throw httpError(
      400,
      "No encontré clientes activos con pago hasta vigente dentro del archivo."
    );
  }

  return withClient(async (client) => {
    await client.query("begin");

    try {
      const clientState = await loadDetailedClientState(client);
      const report = {
        fileName: payload.fileName,
        message:
          "La carga de clientes terminó correctamente desde el archivo de usuarios.",
        considered: parsedClients.length,
        inserted: 0,
        updated: 0,
        matchedByDocument: 0,
        matchedByName: 0,
        totalClients: 0,
      };

      for (const clientPayload of parsedClients) {
        const normalizedName = normalizeComparableText(clientPayload.fullName);
        const normalizedDocument = normalizeComparableText(
          clientPayload.documentNumber
        );

        let existingId = null;
        if (
          normalizedDocument &&
          clientState.byDocument.has(normalizedDocument)
        ) {
          existingId = clientState.byDocument.get(normalizedDocument);
          report.matchedByDocument += 1;
        } else if (normalizedName && clientState.byName.has(normalizedName)) {
          existingId = clientState.byName.get(normalizedName);
          report.matchedByName += 1;
        }

        if (existingId) {
          const current = clientState.byId.get(existingId);
          const result = await client.query(
            `
              update clients
              set
                full_name = $2,
                document_number = $3,
                phone = $4,
                email = $5,
                notes = $6,
                is_client = true,
                is_active = true,
                updated_at = now()
              where id = $1
              returning *
            `,
            [
              existingId,
              clientPayload.fullName,
              clientPayload.documentNumber || current.documentNumber || "",
              clientPayload.phone || current.phone || "",
              clientPayload.email || current.email || "",
              mergeClientImportNotes(current.notes, clientPayload.notes),
            ]
          );

          syncClientImportStateRow(clientState, result.rows[0]);
          report.updated += 1;
          continue;
        }

        const result = await client.query(
          `
            insert into clients (
              full_name,
              document_number,
              phone,
              email,
              notes,
              is_client,
              is_supplier,
              is_active
            )
            values ($1, $2, $3, $4, $5, true, false, true)
            returning *
          `,
          [
            clientPayload.fullName,
            clientPayload.documentNumber,
            clientPayload.phone,
            clientPayload.email,
            clientPayload.notes,
          ]
        );

        syncClientImportStateRow(clientState, result.rows[0]);
        report.inserted += 1;
      }

      const totalResult = await client.query(
        "select count(*)::int as total from clients"
      );
      report.totalClients = totalResult.rows[0].total;

      await client.query("commit");
      return report;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

function parseUsersWorkbookClients(workbook) {
  const firstSheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[firstSheetName];

  if (!sheet) {
    return [];
  }

  const rows = XLSX.utils.sheet_to_json(sheet, {
    defval: "",
    raw: true,
  });
  const todayIso = formatDateInBogota(new Date());

  return rows
    .map((row) => {
      const fullName = cleanExcelText(row["Nombre para mostrar"]);
      const paidUntil = row["Pagado hasta:"];
      const isDeleted = Boolean(row["Borrado"]);

      if (!fullName || isDeleted || !(paidUntil instanceof Date)) {
        return null;
      }

      const paidUntilIso = formatDateInBogota(paidUntil);
      if (!paidUntilIso || paidUntilIso < todayIso) {
        return null;
      }

      const documentNumber =
        cleanExcelText(row["Dni"]) || cleanExcelText(row["Dni(Facturación)"]);
      const phone = cleanExcelText(row["Teléfono"]).replace(/\s+/g, "");
      const email = cleanExcelText(row["Email"]).toLowerCase();
      const tariff = cleanExcelText(row["Tarifa"]);
      const clientType = cleanExcelText(row["Tipo"]);
      const notesParts = [
        "Importado desde archivo de usuarios",
        `Pago hasta: ${paidUntilIso}`,
      ];

      if (tariff) {
        notesParts.push(`Tarifa: ${tariff}`);
      }

      if (clientType) {
        notesParts.push(`Tipo: ${clientType}`);
      }

      return {
        fullName,
        documentNumber,
        phone,
        email,
        notes: notesParts.join(" · "),
      };
    })
    .filter(Boolean);
}

async function loadDetailedClientState(client) {
  const result = await client.query(`
    select
      id,
      full_name,
      document_number,
      phone,
      email,
      notes,
      is_client,
      is_supplier,
      is_active
    from clients
    order by id asc
  `);

  const state = {
    byId: new Map(),
    byName: new Map(),
    byDocument: new Map(),
  };

  result.rows.forEach((row) => {
    syncClientImportStateRow(state, row);
  });

  return state;
}

function syncClientImportStateRow(state, row) {
  const normalizedRow = {
    id: Number(row.id),
    fullName: row.full_name,
    documentNumber: row.document_number || "",
    phone: row.phone || "",
    email: row.email || "",
    notes: row.notes || "",
    isClient: row.is_client !== false,
    isSupplier: Boolean(row.is_supplier),
    isActive: Boolean(row.is_active),
  };

  state.byId.set(normalizedRow.id, normalizedRow);

  const normalizedName = normalizeComparableText(normalizedRow.fullName);
  if (normalizedName) {
    state.byName.set(normalizedName, normalizedRow.id);
  }

  const normalizedDocument = normalizeComparableText(
    normalizedRow.documentNumber
  );
  if (normalizedDocument) {
    state.byDocument.set(normalizedDocument, normalizedRow.id);
  }
}

function mergeClientImportNotes(currentNotes, importedNotes) {
  const current = cleanExcelText(currentNotes);
  const incoming = cleanExcelText(importedNotes);

  if (!current) {
    return incoming;
  }

  if (!incoming) {
    return current;
  }

  if (current === incoming || current.includes(incoming)) {
    return current;
  }

  if (incoming.includes(current)) {
    return incoming;
  }

  return `${current} | ${incoming}`;
}

function formatDateInBogota(value) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    return "";
  }

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(value);
  const map = Object.fromEntries(
    parts
      .filter((item) => item.type !== "literal")
      .map((item) => [item.type, item.value])
  );

  return `${map.year}-${map.month}-${map.day}`;
}

function parseWorkbookForImport(workbook, warnings) {
  const catalogEntries = extractCatalogEntries(workbook, warnings);
  const gymMovements = extractMovementsFromWorkbookSheet(
    workbook,
    "Gimnasio",
    "Gimnasio",
    warnings
  );
  const restaurantMovements = extractMovementsFromWorkbookSheet(
    workbook,
    "Restaurante",
    "Restaurante",
    warnings
  );
  const movements = [...gymMovements, ...restaurantMovements];
  const clientNames = [...new Set(
    movements
      .map((item) => item.cliente)
      .filter(Boolean)
      .map((item) => String(item).trim())
  )];

  return {
    catalogEntries,
    movements,
    clientNames,
  };
}

function extractCatalogEntries(workbook, warnings) {
  const sheet = workbook.Sheets?.Listas;
  if (!sheet) {
    warnings.push("La hoja 'Listas' no existe; se omitió la carga de listas maestras.");
    return [];
  }

  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    raw: true,
  });

  const definitions = [
    { group: "gimnasioCategorias", columnIndex: 0 },
    { group: "restauranteCategorias", columnIndex: 1 },
    { group: "tipos", columnIndex: 2 },
    { group: "mediosPago", columnIndex: 3 },
    { group: "estadosPago", columnIndex: 5 },
  ];

  const entries = [];
  definitions.forEach((definition) => {
    let sortOrder = 1;
    rows.slice(1).forEach((row) => {
      const value = cleanExcelText(row[definition.columnIndex]);
      if (!value) {
        return;
      }

      entries.push({
        group: definition.group,
        value,
        sortOrder,
      });
      sortOrder += 1;
    });
  });

  return uniqueCatalogEntries(entries);
}

function extractMovementsFromWorkbookSheet(workbook, sheetName, businessLine, warnings) {
  const sheet = workbook.Sheets?.[sheetName];
  if (!sheet) {
    warnings.push(`La hoja '${sheetName}' no existe; se omitieron esos movimientos.`);
    return [];
  }

  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    raw: true,
  });

  const headerRowIndex = rows.findIndex((row) => {
    const first = normalizeComparableText(row?.[0]);
    const second = normalizeComparableText(row?.[1]);
    const third = normalizeComparableText(row?.[2]);
    return first === "fecha" && second === "tipo" && third === "categoria";
  });

  if (headerRowIndex < 0) {
    warnings.push(`No encontré la fila de encabezados en la hoja '${sheetName}'.`);
    return [];
  }

  const movements = [];
  rows.slice(headerRowIndex + 1).forEach((row, index) => {
    if (isExcelMovementRowEmpty(row)) {
      return;
    }

    const totalAmount = toPositiveAmount(row[7]);
    const movementType = normalizeImportedMovementType(row[1]);
    const category = cleanExcelText(row[2]);
    const movementDate = excelCellToIsoDate(row[0]);

    if (!movementDate || !movementType || !category || !(totalAmount > 0)) {
      return;
    }

    let paidAmount = toAmount(row[8]);
    if (paidAmount < 0) {
      paidAmount = 0;
    }
    if (paidAmount > totalAmount) {
      warnings.push(
        `${sheetName} fila ${headerRowIndex + index + 2}: el abono superaba el total y fue ajustado al valor total.`
      );
      paidAmount = totalAmount;
    }

    const paymentStatus = resolveImportedPaymentStatus(row[5], totalAmount, paidAmount);
    const paymentMethod = cleanExcelText(row[6]) || "Otro";
    const description =
      cleanExcelText(row[4]) || `${movementType} ${category}`.trim();

    movements.push({
      linea: businessLine,
      fecha: movementDate,
      tipo: movementType,
      categoria: category,
      cliente: cleanExcelText(row[3]),
      descripcion: description,
      estadoPago: paymentStatus,
      medioPago: paymentMethod,
      valorTotal: totalAmount,
      abono: paidAmount,
      observaciones: "",
    });
  });

  return movements;
}

function isExcelMovementRowEmpty(row) {
  return !Array.isArray(row) || row.every((cell) => !cleanExcelText(cell) && !Number(cell));
}

function normalizeImportedMovementType(value) {
  const normalized = normalizeComparableText(value);
  if (normalized === "ingreso") {
    return "Ingreso";
  }
  if (normalized === "gasto") {
    return "Gasto";
  }
  if (normalized === "costo") {
    return "Costo";
  }
  return "";
}

function resolveImportedPaymentStatus(rawValue, totalAmount, paidAmount) {
  const normalized = normalizeComparableText(rawValue);

  if (paidAmount >= totalAmount && totalAmount > 0) {
    return "Pagado";
  }

  if (paidAmount > 0 && paidAmount < totalAmount) {
    return "Parcial";
  }

  if (normalized === "pagado") {
    return "Pagado";
  }

  if (normalized === "parcial") {
    return paidAmount > 0 && paidAmount < totalAmount ? "Parcial" : "Pendiente";
  }

  return "Pendiente";
}

function buildCatalogEntriesFromImportedMovements(movements) {
  const entries = [];

  movements.forEach((movement) => {
    entries.push({
      group: movement.linea === "Gimnasio"
        ? "gimnasioCategorias"
        : "restauranteCategorias",
      value: movement.categoria,
      sortOrder: 999,
    });
    entries.push({
      group: "tipos",
      value: movement.tipo,
      sortOrder: 999,
    });
    entries.push({
      group: "mediosPago",
      value: movement.medioPago,
      sortOrder: 999,
    });
    entries.push({
      group: "estadosPago",
      value: movement.estadoPago,
      sortOrder: 999,
    });
  });

  return uniqueCatalogEntries(entries);
}

function uniqueCatalogEntries(entries) {
  const seen = new Set();
  const uniqueEntries = [];

  entries.forEach((entry) => {
    const value = cleanExcelText(entry.value);
    if (!entry.group || !value) {
      return;
    }

    const key = `${entry.group}::${normalizeComparableText(value)}`;
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    uniqueEntries.push({
      group: entry.group,
      value,
      sortOrder: Number(entry.sortOrder || 999),
    });
  });

  return uniqueEntries;
}

async function loadCatalogState(client) {
  const result = await client.query(
    `
      select id, group_name, value, sort_order, is_active
      from catalog_items
      order by group_name asc, sort_order asc, value asc
    `
  );

  const state = new Map();
  result.rows.forEach((row) => {
    const group = row.group_name;
    const groupMap = state.get(group) || new Map();
    groupMap.set(normalizeComparableText(row.value), {
      id: Number(row.id),
      value: row.value,
      isActive: Boolean(row.is_active),
      sortOrder: Number(row.sort_order || 999),
    });
    state.set(group, groupMap);
  });

  return state;
}

async function upsertCatalogEntries(client, catalogState, entries) {
  let inserted = 0;
  let reactivated = 0;

  for (const entry of entries) {
    const groupMap = catalogState.get(entry.group) || new Map();
    const normalizedKey = normalizeComparableText(entry.value);
    const existing = groupMap.get(normalizedKey);

    if (existing) {
      if (!existing.isActive) {
        await client.query(
          `
            update catalog_items
            set is_active = true, updated_at = now()
            where id = $1
          `,
          [existing.id]
        );
        existing.isActive = true;
        reactivated += 1;
      }
      continue;
    }

    const result = await client.query(
      `
        insert into catalog_items (group_name, value, sort_order, is_active, updated_at)
        values ($1, $2, $3, true, now())
        returning id, group_name, value, sort_order, is_active
      `,
      [entry.group, entry.value, entry.sortOrder]
    );

    const row = result.rows[0];
    groupMap.set(normalizeComparableText(row.value), {
      id: Number(row.id),
      value: row.value,
      isActive: Boolean(row.is_active),
      sortOrder: Number(row.sort_order || 999),
    });
    catalogState.set(entry.group, groupMap);
    inserted += 1;
  }

  return { inserted, reactivated };
}

async function loadClientState(client) {
  const result = await client.query(
    `
      select id, full_name, is_active
      from clients
      order by id asc
    `
  );

  const state = new Map();
  result.rows.forEach((row) => {
    state.set(normalizeComparableText(row.full_name), {
      id: Number(row.id),
      fullName: row.full_name,
      isActive: Boolean(row.is_active),
    });
  });

  return state;
}

async function createMissingClientsFromImport(client, clientState, clientNames) {
  let inserted = 0;
  let matched = 0;

  for (const clientName of clientNames) {
    const cleanName = cleanExcelText(clientName);
    if (!cleanName) {
      continue;
    }

    const normalizedName = normalizeComparableText(cleanName);
    if (clientState.has(normalizedName)) {
      matched += 1;
      continue;
    }

    const result = await client.query(
      `
        insert into clients (
          full_name,
          document_number,
          phone,
          email,
          notes,
          is_client,
          is_supplier,
          is_active
        )
        values ($1, '', '', '', $2, true, false, true)
        returning id, full_name, is_active
      `,
      [cleanName, "Importado desde Excel"]
    );

    clientState.set(normalizedName, {
      id: Number(result.rows[0].id),
      fullName: result.rows[0].full_name,
      isActive: Boolean(result.rows[0].is_active),
    });
    inserted += 1;
  }

  return { inserted, matched };
}

async function loadMovementKeys(client) {
  const result = await client.query(
    `
      select
        business_line,
        movement_date,
        movement_type,
        category,
        client_name,
        description,
        payment_status,
        payment_method,
        total_amount,
        paid_amount
      from movements
      where voided_at is null
    `
  );

  return new Set(result.rows.map((row) => buildMovementKey({
    linea: row.business_line,
    fecha: normalizeDateOnly(row.movement_date),
    tipo: row.movement_type,
    categoria: row.category,
    cliente: row.client_name || "",
    descripcion: row.description,
    estadoPago: row.payment_status,
    medioPago: row.payment_method,
    valorTotal: Number(row.total_amount || 0),
    abono: Number(row.paid_amount || 0),
  })));
}

async function insertImportedMovements(
  client,
  movements,
  catalogState,
  clientState,
  movementKeys,
  warnings,
  registeredByUserId
) {
  let inserted = 0;
  let skipped = 0;

  for (const movement of movements) {
    const canonicalMovement = resolveImportedMovementAgainstCatalogs(
      movement,
      catalogState,
      clientState
    );
    const payload = normalizeMovementPayload(canonicalMovement);
    validateMovementPayload(payload);

    const movementKey = buildMovementKey(payload);
    if (movementKeys.has(movementKey)) {
      skipped += 1;
      continue;
    }

    await client.query(
      `
        insert into movements (
          business_line,
          movement_date,
          movement_type,
          category,
          client_name,
          description,
          payment_status,
          payment_method,
          total_amount,
          paid_amount,
          balance_due,
          cash_flow,
          year,
          month_number,
          month_name,
          notes,
          registered_by_user_id
        )
        values (
          $1, $2, $3, $4, $5, $6, $7, $8,
          $9, $10, $11, $12, $13, $14, $15, $16, $17
        )
      `,
      [
        payload.linea,
        payload.fecha,
        payload.tipo,
        payload.categoria,
        payload.cliente,
        payload.descripcion,
        payload.estadoPago,
        payload.medioPago,
        payload.valorTotal,
        payload.abono,
        payload.saldoPendiente,
        payload.flujoNeto,
        payload.ano,
        payload.mesNumero,
        payload.mesNombre,
        payload.observaciones,
        registeredByUserId || null,
      ]
    );

    movementKeys.add(movementKey);
    inserted += 1;
  }

  if (!inserted && movements.length) {
    warnings.push(
      "Todos los movimientos detectados ya existían en la base o fueron omitidos por duplicado."
    );
  }

  return { inserted, skipped };
}

function resolveImportedMovementAgainstCatalogs(movement, catalogState, clientState) {
  const categoryGroup =
    movement.linea === "Gimnasio" ? "gimnasioCategorias" : "restauranteCategorias";
  const clientMatch = clientState.get(normalizeComparableText(movement.cliente || ""));

  return {
    ...movement,
    categoria: resolveCatalogValue(categoryGroup, movement.categoria, catalogState),
    tipo: resolveCatalogValue("tipos", movement.tipo, catalogState),
    medioPago: resolveCatalogValue("mediosPago", movement.medioPago || "Otro", catalogState),
    estadoPago: resolveCatalogValue("estadosPago", movement.estadoPago, catalogState),
    cliente: clientMatch?.fullName || cleanExcelText(movement.cliente),
  };
}

function resolveCatalogValue(group, rawValue, catalogState) {
  const groupMap = catalogState.get(group);
  const normalizedKey = normalizeComparableText(rawValue);
  if (!groupMap || !groupMap.has(normalizedKey)) {
    return cleanExcelText(rawValue);
  }

  return groupMap.get(normalizedKey).value;
}

function buildMovementKey(movement) {
  return [
    cleanExcelText(movement.linea),
    normalizeDateOnly(movement.fecha),
    cleanExcelText(movement.tipo),
    normalizeComparableText(movement.categoria),
    normalizeComparableText(movement.cliente),
    normalizeComparableText(movement.descripcion),
    cleanExcelText(movement.estadoPago),
    normalizeComparableText(movement.medioPago),
    Number(movement.valorTotal || 0).toFixed(2),
    Number(movement.abono || 0).toFixed(2),
  ].join("::");
}

function excelCellToIsoDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }

  if (typeof value === "number") {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (!parsed) {
      return "";
    }

    return `${String(parsed.y).padStart(4, "0")}-${String(parsed.m).padStart(2, "0")}-${String(parsed.d).padStart(2, "0")}`;
  }

  const text = cleanExcelText(value);
  if (!text) {
    return "";
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }

  return parsed.toISOString().slice(0, 10);
}

function toPositiveAmount(value) {
  const amount = toAmount(value);
  return amount > 0 ? amount : 0;
}

function toAmount(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }

  const cleanValue = String(value || "")
    .replace(/[^\d,.-]/g, "")
    .replace(/\.(?=.*\.)/g, "")
    .replace(",", ".");

  const parsed = Number(cleanValue);
  return Number.isFinite(parsed) ? parsed : 0;
}

function cleanExcelText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeComparableText(value) {
  return cleanExcelText(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function mapCatalogRows(rows) {
  const lists = createEmptyCatalogMap();

  rows
    .filter((row) => Boolean(row.is_active))
    .forEach((row) => {
      if (!lists[row.group_name]) {
        lists[row.group_name] = [];
      }

      lists[row.group_name].push(row.value);
    });

  return lists;
}

function mapCatalogItemRows(rows) {
  const groupedItems = createEmptyCatalogMap();

  rows.forEach((row) => {
    if (!groupedItems[row.group_name]) {
      groupedItems[row.group_name] = [];
    }

    groupedItems[row.group_name].push(mapCatalogItemRow(row));
  });

  return groupedItems;
}

function mapCatalogItemRow(row) {
  return {
    id: Number(row.id),
    group: row.group_name,
    value: row.value,
    defaultAmount: Number(row.default_amount || 0),
    sortOrder: Number(row.sort_order || 0),
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function createEmptyCatalogMap() {
  return {
    gimnasioCategorias: [],
    restauranteCategorias: [],
    tipos: [],
    mediosPago: [],
    estadosPago: [],
  };
}

async function listProgrammingMethods() {
  const result = await query(
    `
      select *
      from programming_methods
      order by sort_order asc, name asc
    `
  );

  return result.rows.map(mapProgrammingMethodRow);
}

async function listProgrammingExercises() {
  const result = await query(
    `
      select *
      from programming_exercises
      order by is_active desc, family asc, category asc, name asc
    `
  );

  return result.rows.map(mapProgrammingExerciseRow);
}

async function listClassPrograms(options = {}) {
  const programId = Number(options.programId || 0);
  const hasProgramId = Number.isInteger(programId) && programId > 0;
  const params = [];
  const whereClause = hasProgramId ? "where cp.id = $1" : "";

  if (hasProgramId) {
    params.push(programId);
  }

  const programResult = await query(
    `
      select
        cp.*,
        exists (select 1 from class_program_enrollments e where e.class_program_id = cp.id) as has_enrollments,
        pm.name as method_name,
        coalesce(nullif(created_by_user.full_name, ''), created_by_user.username) as created_by_name,
        coalesce(nullif(updated_by_user.full_name, ''), updated_by_user.username) as updated_by_name
      from class_programs cp
      join programming_methods pm
        on pm.id = cp.method_id
      join app_users created_by_user
        on created_by_user.id = cp.created_by_user_id
      join app_users updated_by_user
        on updated_by_user.id = cp.updated_by_user_id
      ${whereClause}
      order by cp.is_active desc, cp.class_date asc, cp.updated_at desc, cp.id desc
    `,
    params
  );

  const programIds = programResult.rows.map((row) => Number(row.id));
  if (!programIds.length) {
    return [];
  }

  const [itemsResult, enrollmentsResult] = await Promise.all([
    query(
      `
        select
          cpi.*,
          pe.name as exercise_name,
          pe.family as exercise_family,
          pe.category as exercise_category,
          pe.primary_muscle as exercise_primary_muscle,
          pe.movement_pattern as exercise_movement_pattern,
          pe.equipment as exercise_equipment,
          pm.name as method_name
        from class_program_items cpi
        join programming_exercises pe
          on pe.id = cpi.exercise_id
        left join programming_methods pm
          on pm.id = cpi.method_id
        where cpi.class_program_id = any($1::bigint[])
        order by cpi.class_program_id asc, cpi.sort_order asc, cpi.id asc
      `,
      [programIds]
    ),
    options.editorOnly ? { rows: [] } : query(
      `
        select
          cpe.*,
          a.full_name as athlete_full_name,
          a.document_number as athlete_document_number,
          a.birth_date as athlete_birth_date,
          a.phone as athlete_phone,
          a.email as athlete_email,
          a.emergency_contact_name as athlete_emergency_contact_name,
          a.emergency_contact_phone as athlete_emergency_contact_phone,
          a.medical_notes as athlete_medical_notes,
          a.athlete_notes as athlete_notes
        from class_program_enrollments cpe
        join athletes a
          on a.id = cpe.athlete_id
        where cpe.class_program_id = any($1::bigint[])
        order by cpe.class_program_id asc, lower(a.full_name) asc, cpe.id asc
      `,
      [programIds]
    ),
  ]);

  const itemsByProgramId = new Map();
  itemsResult.rows.forEach((row) => {
    const currentProgramId = Number(row.class_program_id);
    const currentItems = itemsByProgramId.get(currentProgramId) || [];
    currentItems.push(mapClassProgramItemRow(row));
    itemsByProgramId.set(currentProgramId, currentItems);
  });

  const enrollmentIds = enrollmentsResult.rows.map((row) => Number(row.id));
  const enrollmentResultsResult = enrollmentIds.length
    ? await query(
        `
          select
            cper.*,
            cpe.class_program_id
          from class_program_enrollment_results cper
          join class_program_enrollments cpe
            on cpe.id = cper.enrollment_id
          where cper.enrollment_id = any($1::bigint[])
          order by cpe.class_program_id asc, cper.enrollment_id asc, cper.item_sort_order asc, cper.id asc
        `,
        [enrollmentIds]
      )
    : { rows: [] };

  const resultsByEnrollmentId = new Map();
  enrollmentResultsResult.rows.forEach((row) => {
    const currentEnrollmentId = Number(row.enrollment_id);
    const currentResults = resultsByEnrollmentId.get(currentEnrollmentId) || [];
    currentResults.push(mapClassProgramEnrollmentResultRow(row));
    resultsByEnrollmentId.set(currentEnrollmentId, currentResults);
  });

  const enrollmentsByProgramId = new Map();
  enrollmentsResult.rows.forEach((row) => {
    const currentProgramId = Number(row.class_program_id);
    const currentEnrollments = enrollmentsByProgramId.get(currentProgramId) || [];
    currentEnrollments.push(
      mapClassProgramEnrollmentRow(
        row,
        resultsByEnrollmentId.get(Number(row.id)) || []
      )
    );
    enrollmentsByProgramId.set(currentProgramId, currentEnrollments);
  });

  return programResult.rows.map((row) => {
    const program = mapClassProgramRow(
      row,
      itemsByProgramId.get(Number(row.id)) || [],
      enrollmentsByProgramId.get(Number(row.id)) || []
    );
    if (options.editorOnly) {
      for (const key of ["createdByName", "updatedByName", "createdByUserId", "updatedByUserId", "enrollments"]) {
        delete program[key];
      }
    }
    return program;
  });
}

async function readClassProgramById(programId, user) {
  const programs = await listClassPrograms({ programId, editorOnly: user?.role === "programador" });

  if (!programs.length) {
    throw httpError(404, "Programación no encontrada.");
  }

  return programs[0];
}

async function replaceClassProgramItems(client, programId, items) {
  await client.query(
    `
      delete from class_program_items
      where class_program_id = $1
    `,
    [programId]
  );

  for (const item of items) {
    await client.query(
      `
        insert into class_program_items (
          class_program_id,
          sort_order,
          block_name,
          exercise_id,
          method_id,
          prescription,
          repetition_text,
          weight_text,
          condition_notes,
          coach_notes,
          sport_plan
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `,
      [
        programId,
        item.sortOrder,
        item.blockName,
        item.exerciseId,
        item.methodId,
        item.prescription,
        item.repetitionText || "",
        item.weightText || "",
        item.conditionNotes,
        item.coachNotes,
        item.sportPlan,
      ]
    );
  }

  await syncClassProgramEnrollmentResultSnapshots(client, programId, items);
}

async function replaceClassProgramEnrollmentResults(
  client,
  enrollmentId,
  results,
  userId
) {
  await client.query(
    `
      delete from class_program_enrollment_results
      where enrollment_id = $1
    `,
    [enrollmentId]
  );

  const normalizedResults = Array.isArray(results) ? results : [];
  for (const item of normalizedResults) {
    const hasUsefulData = Boolean(
      String(item.resultWeightText || "").trim() ||
        String(item.resultTimeText || "").trim() ||
        String(item.resultNotes || "").trim()
    );

    if (!hasUsefulData) {
      continue;
    }

    await client.query(
      `
        insert into class_program_enrollment_results (
          enrollment_id,
          item_sort_order,
          exercise_name_snapshot,
          result_weight_text,
          result_time_text,
          result_notes,
          updated_by_user_id
        )
        values ($1, $2, $3, $4, $5, $6, $7)
      `,
      [
        enrollmentId,
        item.itemSortOrder,
        item.exerciseNameSnapshot || "",
        item.resultWeightText || "",
        item.resultTimeText || "",
        item.resultNotes || "",
        userId,
      ]
    );
  }
}

async function syncClassProgramEnrollmentResultSnapshots(client, programId, items) {
  const normalizedItems = Array.isArray(items) ? items : [];
  const itemRowsResult = normalizedItems.length
    ? await client.query(
        `
          select
            cpi.sort_order,
            pe.name as exercise_name
          from class_program_items cpi
          join programming_exercises pe
            on pe.id = cpi.exercise_id
          where cpi.class_program_id = $1
          order by cpi.sort_order asc, cpi.id asc
        `,
        [programId]
      )
    : { rows: [] };
  const validSortOrders = itemRowsResult.rows
    .map((row) => Number(row.sort_order || 0))
    .filter((value) => Number.isInteger(value) && value > 0);

  if (!validSortOrders.length) {
    await client.query(
      `
        delete from class_program_enrollment_results
        where enrollment_id in (
          select id
          from class_program_enrollments
          where class_program_id = $1
        )
      `,
      [programId]
    );
    return;
  }

  await client.query(
    `
      delete from class_program_enrollment_results
      where enrollment_id in (
        select id
        from class_program_enrollments
        where class_program_id = $1
      )
      and not (item_sort_order = any($2::integer[]))
    `,
    [programId, validSortOrders]
  );

  for (const row of itemRowsResult.rows) {
    await client.query(
      `
        update class_program_enrollment_results
        set
          exercise_name_snapshot = $3,
          updated_at = now()
        where enrollment_id in (
          select id
          from class_program_enrollments
          where class_program_id = $1
        )
        and item_sort_order = $2
      `,
      [programId, Number(row.sort_order || 0), String(row.exercise_name || "")]
    );
  }
}

async function assertProgrammingExerciseNameAvailable(name, options = {}) {
  const exerciseName = String(name || "").trim();
  const excludeId = Number(options.excludeId || 0);
  const hasExcludeId = Number.isInteger(excludeId) && excludeId > 0;

  const result = await query(
    `
      select id
      from programming_exercises
      where lower(name) = lower($1)
      ${hasExcludeId ? "and id <> $2" : ""}
      limit 1
    `,
    hasExcludeId ? [exerciseName, excludeId] : [exerciseName]
  );

  if (result.rows.length) {
    throw httpError(409, "Ya existe un ejercicio registrado con ese nombre.");
  }
}

async function assertProgrammingReferencesExist(payload) {
  const methodIds = [
    ...new Set(
      [
        payload.methodId,
        ...payload.items
          .map((item) => item.methodId)
          .filter((value) => Number.isInteger(value) && value > 0),
      ].filter((value) => Number.isInteger(value) && value > 0)
    ),
  ];

  if (methodIds.length) {
    const methodResult = await query(
      `
        select id
        from programming_methods
        where id = any($1::bigint[])
      `,
      [methodIds]
    );

    if (methodResult.rows.length !== methodIds.length) {
      throw httpError(
        400,
        "Uno de los métodos seleccionados ya no está disponible."
      );
    }
  }

  const exerciseIds = [
    ...new Set(
      payload.items
        .map((item) => item.exerciseId)
        .filter((value) => Number.isInteger(value) && value > 0)
    ),
  ];

  const exerciseResult = await query(
    `
      select id, name
      from programming_exercises
      where id = any($1::bigint[])
    `,
    [exerciseIds]
  );

  if (exerciseResult.rows.length !== exerciseIds.length) {
    throw httpError(
      400,
      "Uno de los ejercicios seleccionados ya no está disponible."
    );
  }
  const names = new Map(exerciseResult.rows.map(row => [Number(row.id), row.name]));
  for (const item of payload.items) {
    if (!item.sportPlan?.mode) continue;
    try { hyroxPlan.goal(hyroxPlan.referenceFor(names.get(item.exerciseId)), item.sportPlan); }
    catch (error) { throw httpError(400, error.message); }
  }
}

async function assertClassProgramExists(programId) {
  const result = await query(
    `
      select id
      from class_programs
      where id = $1 and sport is null
      limit 1
    `,
    [programId]
  );

  if (!result.rows.length) {
    throw httpError(404, "Programación no encontrada.");
  }
}

async function assertAthleteExistsForProgramming(athleteId) {
  const result = await query(
    `
      select id
      from athletes
      where id = $1
        and is_active = true
      limit 1
    `,
    [athleteId]
  );

  if (!result.rows.length) {
    throw httpError(404, "El atleta seleccionado no existe o está inactivo.");
  }
}

async function assertProgrammingAthleteIdentityAvailable(payload, options = {}) {
  const excludeId = Number(options.excludeId || 0);

  if (payload.documentNumber) {
    const documentResult = await query(
      `
        select id
        from athletes
        where document_number = $1
          and ($2::bigint <= 0 or id <> $2::bigint)
        limit 1
      `,
      [payload.documentNumber, excludeId]
    );

    if (documentResult.rows.length) {
      throw httpError(409, "Ya existe un atleta registrado con ese documento.");
    }
  }

  const nameResult = await query(
    `
      select id
      from athletes
      where lower(full_name) = lower($1)
        and ($2::bigint <= 0 or id <> $2::bigint)
      limit 1
    `,
    [payload.fullName, excludeId]
  );

  if (nameResult.rows.length) {
    throw httpError(409, "Ya existe un atleta registrado con ese nombre.");
  }
}

function mapProgrammingMethodRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    code: row.code,
    description: row.description || "",
    prescriptionGuide: row.prescription_guide || "",
    structureHint: row.structure_hint || "",
    sortOrder: Number(row.sort_order || 0),
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapProgrammingExerciseRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    family: row.family,
    category: row.category,
    primaryMuscle: row.primary_muscle,
    movementPattern: row.movement_pattern || "",
    equipment: row.equipment || "",
    coachingNotes: row.coaching_notes || "",
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapProgrammingAthleteRow(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    documentNumber: row.document_number || "",
    birthDate: normalizeDateOnly(row.birth_date),
    phone: row.phone || "",
    email: row.email || "",
    emergencyContactName: row.emergency_contact_name || "",
    emergencyContactPhone: row.emergency_contact_phone || "",
    medicalNotes: row.medical_notes || "",
    athleteNotes: row.athlete_notes || "",
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapClassProgramItemRow(row) {
  return {
    id: Number(row.id),
    classProgramId: Number(row.class_program_id),
    sortOrder: Number(row.sort_order || 0),
    blockName: row.block_name,
    sportPlan: row.sport_plan || {},
    exerciseId: Number(row.exercise_id),
    exerciseName: row.exercise_name,
    exerciseFamily: row.exercise_family,
    exerciseCategory: row.exercise_category,
    exercisePrimaryMuscle: row.exercise_primary_muscle,
    exerciseMovementPattern: row.exercise_movement_pattern || "",
    exerciseEquipment: row.exercise_equipment || "",
    methodId: row.method_id ? Number(row.method_id) : null,
    methodName: row.method_name || "",
    prescription: row.prescription || "",
    repetitionText: row.repetition_text || "",
    weightText: row.weight_text || "",
    conditionNotes: row.condition_notes || "",
    coachNotes: row.coach_notes || "",
    createdAt: row.created_at || null,
  };
}

function mapClassProgramEnrollmentResultRow(row) {
  return {
    id: Number(row.id),
    enrollmentId: Number(row.enrollment_id),
    itemSortOrder: Number(row.item_sort_order || 0),
    exerciseNameSnapshot: row.exercise_name_snapshot || "",
    resultWeightText: row.result_weight_text || "",
    resultTimeText: row.result_time_text || "",
    resultNotes: row.result_notes || "",
    updatedByUserId: Number(row.updated_by_user_id || 0),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapClassProgramEnrollmentRow(row, results = []) {
  return {
    id: Number(row.id),
    classProgramId: Number(row.class_program_id),
    athleteId: Number(row.athlete_id || 0),
    athleteFullName: row.athlete_full_name || "",
    athleteDocumentNumber: row.athlete_document_number || "",
    athleteBirthDate: normalizeDateOnly(row.athlete_birth_date),
    athletePhone: row.athlete_phone || "",
    athleteEmail: row.athlete_email || "",
    athleteEmergencyContactName: row.athlete_emergency_contact_name || "",
    athleteEmergencyContactPhone: row.athlete_emergency_contact_phone || "",
    athleteMedicalNotes: row.athlete_medical_notes || "",
    athleteNotes: row.athlete_notes || "",
    generalNotes: row.general_notes || "",
    createdByUserId: Number(row.created_by_user_id || 0),
    updatedByUserId: Number(row.updated_by_user_id || 0),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    results,
  };
}

function mapClassProgramRow(row, items = [], enrollments = []) {
  return {
    id: Number(row.id),
    classDate: normalizeDateOnly(row.class_date),
    sport: row.sport || "",
    published: row.coach_id != null,
    hasEnrollments: Boolean(row.has_enrollments),
    title: row.title,
    classGroup: row.class_group || "",
    focusArea: row.focus_area || "",
    methodId: Number(row.method_id),
    methodName: row.method_name || "",
    durationMinutes: Number(row.duration_minutes || 0),
    objective: row.objective || "",
    generalNotes: row.general_notes || "",
    isActive: Boolean(row.is_active),
    createdByUserId: Number(row.created_by_user_id || 0),
    updatedByUserId: Number(row.updated_by_user_id || 0),
    createdByName: row.created_by_name || "",
    updatedByName: row.updated_by_name || "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    items,
    enrollments,
  };
}

async function syncCatalogValueRename(client, group, previousValue, nextValue) {
  if (!previousValue || !nextValue || previousValue === nextValue) {
    return;
  }

  if (group === "gimnasioCategorias") {
    await client.query(
      `
        update movements
        set
          category = $2,
          updated_at = now()
        where business_line = 'Gimnasio'
          and category = $1
      `,
      [previousValue, nextValue]
    );
    return;
  }

  if (group === "restauranteCategorias") {
    await client.query(
      `
        update movements
        set
          category = $2,
          updated_at = now()
        where business_line = 'Restaurante'
          and category = $1
      `,
      [previousValue, nextValue]
    );
    return;
  }

  if (group === "mediosPago") {
    await Promise.all([
      client.query("update box_closures set payment_method = $2 where payment_method = $1", [previousValue, nextValue]),
      client.query(
        "update box_balance_adjustments set payment_method = $2 where payment_method = $1",
        [previousValue, nextValue]
      ),
      client.query(
        `
          update movements
          set
            payment_method = $2,
            updated_at = now()
          where payment_method = $1
        `,
        [previousValue, nextValue]
      ),
      client.query(
        `
          update movement_collections
          set payment_method = $2
          where payment_method = $1
        `,
        [previousValue, nextValue]
      ),
      client.query(
        `
          update box_transfers
          set
            source_payment_method = $2
          where source_payment_method = $1
        `,
        [previousValue, nextValue]
      ),
      client.query(
        `
          update box_transfers
          set
            target_payment_method = $2
          where target_payment_method = $1
        `,
        [previousValue, nextValue]
      ),
    ]);
  }
}

async function syncClientNameRename(client, previousValue, nextValue) {
  if (!previousValue || !nextValue || previousValue === nextValue) {
    return;
  }

  await client.query(
    `
      update movements
      set
        client_name = $2,
        updated_at = now()
      where lower(trim(client_name)) = lower(trim($1))
    `,
    [previousValue, nextValue]
  );
}

function getCurrentIsoDateInBogota() {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  return formatter.format(new Date());
}

function getInventoryStockDelta(movementType, quantity) {
  const normalizedQuantity = Number(quantity || 0);

  if (!normalizedQuantity) {
    return 0;
  }

  if (movementType === "entrada" || movementType === "ajuste_positivo") {
    return normalizedQuantity;
  }

  if (movementType === "salida" || movementType === "ajuste_negativo") {
    return normalizedQuantity * -1;
  }

  return 0;
}

function normalizeMovementInventoryEffect(effect) {
  const normalizedEffect = String(effect || "ninguno").trim().toLowerCase();
  return ["entrada", "salida"].includes(normalizedEffect)
    ? normalizedEffect
    : "ninguno";
}

function movementInventoryEffectToStockType(effect) {
  return normalizeMovementInventoryEffect(effect) === "salida"
    ? "salida"
    : "entrada";
}

function resolveInventoryUnitCostFromMovement(payload, productRow) {
  const quantity = Number(payload.inventoryQuantity || 0);
  if (!(quantity > 0)) {
    return 0;
  }

  if (normalizeMovementInventoryEffect(payload.inventoryEffect) === "entrada") {
    return Number((Number(payload.valorTotal || 0) / quantity).toFixed(2));
  }

  return Number(productRow?.cost_price || 0);
}

async function lockInventoryProductForMovement(client, productId) {
  const result = await client.query(
    `
      select *
      from inventory_products
      where id = $1
      limit 1
      for update
    `,
    [productId]
  );

  if (!result.rows.length) {
    throw httpError(404, "Producto de inventario no encontrado.");
  }

  return result.rows[0];
}

async function assertMovementInventoryProductSelection(
  client,
  payload,
  options = {}
) {
  const productId = Number(payload.inventoryProductId || 0);
  if (!(productId > 0)) {
    return null;
  }

  const result = await client.query(
    `
      select id, name, tracks_stock, is_active
      from inventory_products
      where id = $1
      limit 1
    `,
    [productId]
  );

  if (!result.rows.length) {
    throw httpError(404, "El producto relacionado no existe.");
  }

  const product = result.rows[0];
  const allowInactiveProductId = Number(
    options.allowInactiveInventoryProductId || 0
  );
  if (!product.is_active && allowInactiveProductId !== Number(product.id)) {
    throw httpError(
      400,
      "El producto seleccionado esta inactivo. Activalo antes de registrar el costo."
    );
  }

  const inventoryEffect = normalizeMovementInventoryEffect(
    payload.inventoryEffect
  );
  const preservesHistoricalProductMode =
    allowInactiveProductId === Number(product.id) &&
    inventoryEffect ===
      normalizeMovementInventoryEffect(
        options.allowHistoricalInventoryEffect || "ninguno"
      );
  if (
    inventoryEffect === "ninguno" &&
    product.tracks_stock &&
    !preservesHistoricalProductMode
  ) {
    throw httpError(
      400,
      "El producto seleccionado es inventariable. Usa la opcion Compra de inventario."
    );
  }

  if (
    inventoryEffect !== "ninguno" &&
    !product.tracks_stock &&
    !preservesHistoricalProductMode
  ) {
    throw httpError(
      400,
      "El producto seleccionado no maneja inventario y no puede generar movimientos de stock."
    );
  }

  return product;
}

async function getBusinessProductInventoryProfile(
  client,
  businessProductId,
  businessLine,
  options = {}
) {
  if (!(Number(businessProductId) > 0)) {
    return null;
  }

  const productResult = await client.query(
    `
      select
        bp.*,
        ip.name as direct_inventory_product_name
      from business_products bp
      left join inventory_products ip
        on ip.id = bp.direct_inventory_product_id
      where bp.id = $1
      limit 1
    `,
    [businessProductId]
  );

  if (!productResult.rows.length) {
    throw httpError(404, "El producto o servicio relacionado no existe.");
  }

  const productRow = productResult.rows[0];
  if (businessLine && productRow.business_line !== businessLine) {
    throw httpError(
      400,
      "El producto o servicio seleccionado no corresponde a la línea del movimiento."
    );
  }

  const allowInactiveBusinessProductId = Number(
    options.allowInactiveBusinessProductId || 0
  );
  if (
    !productRow.is_active &&
    allowInactiveBusinessProductId !== Number(productRow.id)
  ) {
    throw httpError(
      400,
      "El producto o servicio seleccionado esta inactivo. Activalo antes de registrar la venta."
    );
  }

  const componentsResult = await client.query(
    `
      select
        bpc.*,
        ip.name as inventory_product_name
      from business_product_components bpc
      join inventory_products ip
        on ip.id = bpc.inventory_product_id
      where bpc.business_product_id = $1
      order by bpc.sort_order asc, bpc.id asc
    `,
    [businessProductId]
  );

  return {
    product: productRow,
    components: componentsResult.rows,
  };
}

async function applyMovementInventoryLink(client, movementId, payload, authUserId) {
  if (normalizeMovementInventoryEffect(payload.inventoryEffect) === "ninguno") {
    return null;
  }

  const productRow = await lockInventoryProductForMovement(
    client,
    payload.inventoryProductId
  );
  const movementType = movementInventoryEffectToStockType(payload.inventoryEffect);
  const stockBefore = Number(productRow.current_stock || 0);
  const delta = getInventoryStockDelta(movementType, payload.inventoryQuantity);
  const stockAfter = Number((stockBefore + delta).toFixed(2));

  if (stockAfter < 0) {
    throw httpError(
      400,
      `El producto ${productRow.name} no tiene stock suficiente para registrar esa salida.`
    );
  }

  const unitCost = resolveInventoryUnitCostFromMovement(payload, productRow);
  const reference = [
    `Movimiento #${movementId}`,
    payload.tipo,
    payload.categoria,
  ]
    .filter(Boolean)
    .join(" · ");

  await client.query(
    `
      insert into inventory_stock_movements (
        inventory_product_id,
        source_movement_id,
        movement_date,
        movement_type,
        quantity,
        unit_cost,
        stock_before,
        stock_after,
        reference,
        notes,
        registered_by_user_id
      )
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `,
    [
      payload.inventoryProductId,
      movementId,
      payload.fecha,
      movementType,
      payload.inventoryQuantity,
      unitCost,
      stockBefore,
      stockAfter,
      reference,
      payload.observaciones || payload.descripcion || "",
      Number(authUserId),
    ]
  );

  await client.query(
    `
      update inventory_products
      set
        current_stock = $2,
        cost_price = case
          when $4 = 'entrada' and $3::numeric > 0 then $3::numeric
          else cost_price
        end,
        updated_at = now()
      where id = $1
    `,
    [
      payload.inventoryProductId,
      stockAfter,
      unitCost,
      movementType,
    ]
  );

  return {
    inventoryProductId: Number(payload.inventoryProductId),
    inventoryQuantity: Number(payload.inventoryQuantity),
    inventoryEffect: normalizeMovementInventoryEffect(payload.inventoryEffect),
  };
}

function buildInventoryLinksFromMovementPayload(payload, businessProductProfile = null) {
  const links = [];

  if (normalizeMovementInventoryEffect(payload.inventoryEffect) !== "ninguno") {
    links.push({
      inventoryProductId: Number(payload.inventoryProductId),
      quantity: Number(payload.inventoryQuantity || 0),
      effect: normalizeMovementInventoryEffect(payload.inventoryEffect),
      referenceParts: [payload.tipo, payload.categoria, "Manual"],
      notes: payload.observaciones || payload.descripcion || "",
      sourceType: "manual",
    });
  }

  if (!businessProductProfile) {
    return links;
  }

  const { product, components } = businessProductProfile;
  const hasAutomaticInventory =
    Number(product.direct_inventory_product_id || 0) > 0 || components.length > 0;

  if (!hasAutomaticInventory) {
    return links;
  }

  if (payload.tipo !== "Ingreso") {
    return links;
  }

  if (hasAutomaticInventory && links.length) {
    throw httpError(
      400,
      "Si seleccionas un producto o servicio con receta o stock directo, no combines un enlace manual de inventario en el mismo movimiento."
    );
  }

  if ((Number(product.direct_inventory_product_id || 0) > 0) && payload.tipo !== "Ingreso") {
    throw httpError(
      400,
      "Los productos o servicios con impacto de inventario automático solo se pueden usar en movimientos de ingreso."
    );
  }

  if (components.length && payload.tipo !== "Ingreso") {
    throw httpError(
      400,
      "Las recetas solo se descuentan automáticamente cuando registras una venta o ingreso."
    );
  }

  if (Number(product.direct_inventory_product_id || 0) > 0) {
    links.push({
      inventoryProductId: Number(product.direct_inventory_product_id),
      quantity: Number(product.direct_inventory_quantity || 0) || 1,
      effect: "salida",
      referenceParts: [payload.tipo, product.name, "Venta directa"],
      notes: payload.observaciones || payload.descripcion || product.notes || "",
      sourceType: "business-product-direct",
    });
  }

  components.forEach((component) => {
    links.push({
      inventoryProductId: Number(component.inventory_product_id),
      quantity: Number(component.quantity || 0),
      effect: "salida",
      referenceParts: [payload.tipo, product.name, "Receta"],
      notes:
        payload.observaciones ||
        payload.descripcion ||
        component.notes ||
        product.notes ||
        "",
      sourceType: "business-product-component",
    });
  });

  return links;
}

async function applyMovementInventoryLink(
  client,
  movementId,
  payload,
  authUserId,
  options = {}
) {
  const businessProductProfile = payload.businessProductId
    ? await getBusinessProductInventoryProfile(
        client,
        payload.businessProductId,
        payload.linea,
        options
      )
    : null;
  const links = buildInventoryLinksFromMovementPayload(payload, businessProductProfile);

  if (!links.length) {
    return [];
  }

  const appliedLinks = [];

  for (const link of links) {
    if (!(link.inventoryProductId > 0) || !(link.quantity > 0)) {
      continue;
    }

    const productRow = await lockInventoryProductForMovement(
      client,
      link.inventoryProductId
    );
    const movementType = movementInventoryEffectToStockType(link.effect);
    const stockBefore = Number(productRow.current_stock || 0);
    const delta = getInventoryStockDelta(movementType, link.quantity);
    const stockAfter = Number((stockBefore + delta).toFixed(2));

    if (stockAfter < 0) {
      throw httpError(
        400,
        `El producto ${productRow.name} no tiene stock suficiente para registrar esa salida.`
      );
    }

    const unitCost =
      movementType === "entrada"
        ? resolveInventoryUnitCostFromMovement(
            {
              ...payload,
              inventoryQuantity: link.quantity,
              inventoryEffect: link.effect,
            },
            productRow
          )
        : Number(productRow.cost_price || 0);
    const reference = [
      `Movimiento #${movementId}`,
      ...link.referenceParts,
    ]
      .filter(Boolean)
      .join(" · ");

    await client.query(
      `
        insert into inventory_stock_movements (
          inventory_product_id,
          source_movement_id,
          movement_date,
          movement_type,
          quantity,
          unit_cost,
          stock_before,
          stock_after,
          reference,
          notes,
          registered_by_user_id
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `,
      [
        link.inventoryProductId,
        movementId,
        payload.fecha,
        movementType,
        link.quantity,
        unitCost,
        stockBefore,
        stockAfter,
        reference,
        link.notes || "",
        Number(authUserId),
      ]
    );

    await client.query(
      `
        update inventory_products
        set
          current_stock = $2,
          cost_price = case
            when $4 = 'entrada' and $3::numeric > 0 then $3::numeric
            else cost_price
          end,
          updated_at = now()
        where id = $1
      `,
      [
        link.inventoryProductId,
        stockAfter,
        unitCost,
        movementType,
      ]
    );

    appliedLinks.push({
      inventoryProductId: Number(link.inventoryProductId),
      inventoryQuantity: Number(link.quantity),
      inventoryEffect: normalizeMovementInventoryEffect(link.effect),
      sourceType: link.sourceType,
    });
  }

  return appliedLinks;
}

async function ensureSalesComboRulesTable() {
  await query(
    `
      create table if not exists sales_combo_rules (
        id bigserial primary key,
        name text not null,
        business_line text not null check (business_line in ('Gimnasio', 'Restaurante')),
        trigger_business_product_id bigint not null references business_products(id) on delete restrict,
        target_business_product_id bigint not null references business_products(id) on delete restrict,
        target_unit_price numeric(14, 2) not null check (target_unit_price >= 0),
        max_target_units_per_trigger integer not null default 1 check (max_target_units_per_trigger > 0),
        notes text not null default '',
        is_active boolean not null default true,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        unique (business_line, trigger_business_product_id, target_business_product_id)
      )
    `
  );

  await query(
    `
      create index if not exists sales_combo_rules_line_idx
        on sales_combo_rules(business_line, is_active, id)
    `
  );
}

async function listSalesComboRulesRows() {
  await ensureSalesComboRulesTable();

  return query(
    `
      select
        scr.*,
        trigger_bp.name as trigger_business_product_name,
        trigger_bp.item_type as trigger_business_product_item_type,
        target_bp.name as target_business_product_name,
        target_bp.item_type as target_business_product_item_type
      from sales_combo_rules scr
      join business_products trigger_bp
        on trigger_bp.id = scr.trigger_business_product_id
      join business_products target_bp
        on target_bp.id = scr.target_business_product_id
      order by
        scr.is_active desc,
        scr.business_line asc,
        scr.name asc,
        scr.id asc
    `
  );
}

async function readSalesComboRuleById(ruleId) {
  await ensureSalesComboRulesTable();

  const result = await query(
    `
      select
        scr.*,
        trigger_bp.name as trigger_business_product_name,
        trigger_bp.item_type as trigger_business_product_item_type,
        target_bp.name as target_business_product_name,
        target_bp.item_type as target_business_product_item_type
      from sales_combo_rules scr
      join business_products trigger_bp
        on trigger_bp.id = scr.trigger_business_product_id
      join business_products target_bp
        on target_bp.id = scr.target_business_product_id
      where scr.id = $1
      limit 1
    `,
    [Number(ruleId || 0)]
  );

  if (!result.rows.length) {
    return null;
  }

  return mapSalesComboRuleRow(result.rows[0]);
}

async function assertSalesComboBusinessProducts(client, payload) {
  const targetIds = payload.targetBusinessProductIds?.length
    ? payload.targetBusinessProductIds
    : payload.targetBusinessProductId > 0
      ? [payload.targetBusinessProductId]
      : [];
  const requestedIds = [
    Number(payload.triggerBusinessProductId || 0),
    ...targetIds,
  ].filter((value) => Number.isInteger(value) && value > 0);

  const productsResult = await client.query(
    `
      select id, business_line, default_amount
      from business_products
      where id = any($1::bigint[])
    `,
    [requestedIds]
  );

  const rowsById = new Map(
    productsResult.rows.map((row) => [Number(row.id || 0), row])
  );
  const triggerProduct = rowsById.get(Number(payload.triggerBusinessProductId || 0));
  const targetProducts = targetIds.map((targetId) =>
    rowsById.get(Number(targetId || 0))
  );

  if (!triggerProduct || targetProducts.some((item) => !item)) {
    throw httpError(
      400,
      "Uno de los productos o servicios seleccionados no existe."
    );
  }

  const hasInvalidBusinessLine =
    triggerProduct.business_line !== payload.businessLine ||
    targetProducts.some((item) => item.business_line !== payload.businessLine);

  if (hasInvalidBusinessLine) {
    throw httpError(
      400,
      "Los productos del combo deben pertenecer a la misma linea de negocio de la regla."
    );
  }

  if (
    targetIds.length === 1 &&
    targetIds[0] === Number(payload.triggerBusinessProductId || 0)
  ) {
    const regularPackageValue =
      Number(triggerProduct.default_amount || 0) *
      Number(payload.maxTargetUnitsPerTrigger || 0);
    if (
      regularPackageValue > 0 &&
      Number(payload.targetUnitPrice || 0) >= regularPackageValue
    ) {
      throw httpError(
        400,
        `El precio total del paquete debe ser menor que ${regularPackageValue}.`
      );
    }
  }
}

function mapInventoryAssetRow(row) {
  return {
    id: Number(row.id || 0),
    name: row.name || "",
    category: row.category || "",
    location: row.location || "",
    conditionStatus: row.condition_status || "Operativo",
    brandModel: row.brand_model || "",
    serialNumber: row.serial_number || "",
    purchaseDate: normalizeDateOnly(row.purchase_date),
    purchaseValue: Number(row.purchase_value || 0),
    notes: row.notes || "",
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapInventoryProductRow(row) {
  return {
    id: Number(row.id || 0),
    name: row.name || "",
    area: row.area || "",
    itemKind: row.item_kind || "Insumo",
    tracksStock: Boolean(row.tracks_stock),
    category: row.category || "",
    unitName: row.unit_name || "",
    currentStock: Number(row.current_stock || 0),
    minimumStock: Number(row.minimum_stock || 0),
    costPrice: Number(row.cost_price || 0),
    salePrice: Number(row.sale_price || 0),
    notes: row.notes || "",
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapBusinessProductRow(row) {
  return {
    id: Number(row.id || 0),
    name: row.name || "",
    businessLine: row.business_line || "",
    inventoryProductId: Number(row.inventory_product_id || 0),
    inventoryProductName: row.inventory_product_name || "",
    inventoryProductArea: row.inventory_product_area || "",
    inventoryProductKind: row.inventory_product_kind || "",
    inventoryProductUnitName: row.inventory_product_unit_name || "",
    itemType: row.item_type || "Producto",
    category: row.category || "",
    defaultAmount: Number(row.default_amount || 0),
    directInventoryProductId: Number(row.direct_inventory_product_id || 0),
    directInventoryProductName: row.direct_inventory_product_name || "",
    directInventoryProductUnitName: row.direct_inventory_product_unit_name || "",
    directInventoryQuantity: Number(row.direct_inventory_quantity || 0),
    notes: row.notes || "",
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapBusinessProductComponentRow(row) {
  return {
    id: Number(row.id || 0),
    businessProductId: Number(row.business_product_id || 0),
    inventoryProductId: Number(row.inventory_product_id || 0),
    inventoryProductName: row.inventory_product_name || "",
    inventoryProductArea: row.inventory_product_area || "",
    inventoryProductUnitName: row.inventory_product_unit_name || "",
    quantity: Number(row.quantity || 0),
    notes: row.notes || "",
    sortOrder: Number(row.sort_order || 0),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapSalesComboRuleRow(row) {
  return {
    id: Number(row.id || 0),
    name: row.name || "",
    businessLine: row.business_line || "",
    triggerBusinessProductId: Number(row.trigger_business_product_id || 0),
    triggerBusinessProductName: row.trigger_business_product_name || "",
    triggerBusinessProductType: row.trigger_business_product_item_type || "",
    targetBusinessProductId: Number(row.target_business_product_id || 0),
    targetBusinessProductName: row.target_business_product_name || "",
    targetBusinessProductType: row.target_business_product_item_type || "",
    targetUnitPrice: Number(row.target_unit_price || 0),
    maxTargetUnitsPerTrigger: Number(row.max_target_units_per_trigger || 0),
    notes: row.notes || "",
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapUserActivityRow(row) {
  return {
    id: Number(row.id || 0),
    title: row.title || "",
    description: row.description || "",
    assignedToUserId: Number(row.assigned_to_user_id || 0),
    assignedToName:
      row.assigned_to_name || row.assigned_to_username || "Usuario",
    assignedToUsername: row.assigned_to_username || "",
    assignedToRole: row.assigned_to_role || "",
    assignedByUserId: Number(row.assigned_by_user_id || 0),
    assignedByName:
      row.assigned_by_name || row.assigned_by_username || "Sistema",
    dueDate: normalizeDateOnly(row.due_date),
    priority: row.priority || "Media",
    status: row.status || "Pendiente",
    resultNotes: row.result_notes || "",
    completedAt: row.completed_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function listUserActivities(user) {
  const isAdmin = user?.role === "administrador";
  return query(
    `
      select
        ua.*,
        coalesce(nullif(assigned_to.full_name, ''), assigned_to.username) as assigned_to_name,
        assigned_to.username as assigned_to_username,
        assigned_to.role as assigned_to_role,
        coalesce(nullif(assigned_by.full_name, ''), assigned_by.username) as assigned_by_name,
        assigned_by.username as assigned_by_username
      from user_activities ua
      join app_users assigned_to
        on assigned_to.id = ua.assigned_to_user_id
      join app_users assigned_by
        on assigned_by.id = ua.assigned_by_user_id
      ${isAdmin ? "" : "where ua.assigned_to_user_id = $1"}
      order by
        case ua.status
          when 'Pendiente' then 0
          when 'En gestion' then 1
          when 'Completada' then 2
          else 3
        end,
        ua.due_date nulls last,
        ua.created_at desc,
        ua.id desc
    `,
    isAdmin ? [] : [Number(user?.id || 0)]
  );
}

async function readUserActivityById(activityId) {
  const result = await query(
    `
      select
        ua.*,
        coalesce(nullif(assigned_to.full_name, ''), assigned_to.username) as assigned_to_name,
        assigned_to.username as assigned_to_username,
        assigned_to.role as assigned_to_role,
        coalesce(nullif(assigned_by.full_name, ''), assigned_by.username) as assigned_by_name,
        assigned_by.username as assigned_by_username
      from user_activities ua
      join app_users assigned_to
        on assigned_to.id = ua.assigned_to_user_id
      join app_users assigned_by
        on assigned_by.id = ua.assigned_by_user_id
      where ua.id = $1
      limit 1
    `,
    [Number(activityId)]
  );

  return result.rows[0] || null;
}

function normalizeUserActivityPayload(body) {
  return {
    title: String(body.title || "").trim(),
    description: String(body.description || "").trim(),
    assignedToUserId: Number(body.assignedToUserId || 0),
    dueDate: normalizeDateOnly(body.dueDate),
    priority: String(body.priority || "Media").trim(),
  };
}

function normalizeUserActivityUpdatePayload(body, options = {}) {
  const allowAssignmentFields = Boolean(options.allowAssignmentFields);
  const payload = {
    title: null,
    description: null,
    assignedToUserId: null,
    dueDate: "",
    dueDateWasProvided: Object.prototype.hasOwnProperty.call(body, "dueDate"),
    priority: null,
    status: Object.prototype.hasOwnProperty.call(body, "status")
      ? String(body.status || "").trim()
      : null,
    resultNotes: Object.prototype.hasOwnProperty.call(body, "resultNotes")
      ? String(body.resultNotes || "").trim()
      : null,
  };

  if (allowAssignmentFields) {
    if (Object.prototype.hasOwnProperty.call(body, "title")) {
      payload.title = String(body.title || "").trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, "description")) {
      payload.description = String(body.description || "").trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, "assignedToUserId")) {
      payload.assignedToUserId = Number(body.assignedToUserId || 0);
    }
    if (Object.prototype.hasOwnProperty.call(body, "priority")) {
      payload.priority = String(body.priority || "").trim();
    }
  }

  if (payload.dueDateWasProvided) {
    payload.dueDate = normalizeDateOnly(body.dueDate);
  }

  return payload;
}

function validateUserActivityPayload(payload) {
  if (!payload.title) {
    throw httpError(400, "Escribe el titulo de la actividad.");
  }

  if (!Number.isInteger(payload.assignedToUserId) || payload.assignedToUserId <= 0) {
    throw httpError(400, "Selecciona el usuario responsable de la actividad.");
  }

  if (payload.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(payload.dueDate)) {
    throw httpError(400, "La fecha limite de la actividad no es valida.");
  }

  if (!["Baja", "Media", "Alta"].includes(payload.priority)) {
    throw httpError(400, "Selecciona una prioridad valida para la actividad.");
  }
}

function validateUserActivityUpdatePayload(payload) {
  if (payload.title !== null && !payload.title) {
    throw httpError(400, "El titulo de la actividad no puede quedar vacio.");
  }

  if (
    payload.assignedToUserId !== null &&
    (!Number.isInteger(payload.assignedToUserId) || payload.assignedToUserId <= 0)
  ) {
    throw httpError(400, "Selecciona un usuario activo para reasignar la actividad.");
  }

  if (
    payload.dueDateWasProvided &&
    payload.dueDate &&
    !/^\d{4}-\d{2}-\d{2}$/.test(payload.dueDate)
  ) {
    throw httpError(400, "La fecha limite de la actividad no es valida.");
  }

  if (payload.priority !== null && !["Baja", "Media", "Alta"].includes(payload.priority)) {
    throw httpError(400, "Selecciona una prioridad valida para la actividad.");
  }

  if (
    payload.status !== null &&
    !["Pendiente", "En gestion", "Completada", "Cancelada"].includes(payload.status)
  ) {
    throw httpError(400, "Selecciona un estado valido para la actividad.");
  }
}

function mapInventoryStockMovementRow(row) {
  return {
    id: Number(row.id || 0),
    inventoryProductId: Number(row.inventory_product_id || 0),
    sourceMovementId: Number(row.source_movement_id || 0),
    sourceVoided: Boolean(row.source_voided_at),
    reversalOfId: Number(row.reversal_of_id || 0),
    productName: row.product_name || "",
    productArea: row.product_area || "",
    productUnitName: row.product_unit_name || "",
    movementDate: normalizeDateOnly(row.movement_date),
    movementType: row.movement_type || "",
    quantity: Number(row.quantity || 0),
    unitCost: Number(row.unit_cost || 0),
    stockBefore: Number(row.stock_before || 0),
    stockAfter: Number(row.stock_after || 0),
    reference: row.reference || "",
    notes: row.notes || "",
    registeredBy:
      row.registered_by_name || row.registered_by_username || "Sistema",
    createdAt: row.created_at || null,
  };
}

function mapClientRow(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    alias: row.alias || "",
    documentNumber: row.document_number || "",
    phone: row.phone || "",
    email: row.email || "",
    notes: row.notes || "",
    isClient: row.is_client !== false,
    isSupplier: Boolean(row.is_supplier),
    isActive: Boolean(row.is_active),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapPromotionCampaignRow(row) {
  const capacity = Number(row.capacity || 0);
  const registeredCount = Number(row.registered_count || 0);
  const activationStartDate = normalizeDateOnly(row.activation_start_date);

  return {
    id: Number(row.id),
    code: row.code,
    name: row.name,
    targetMonth: normalizeDateOnly(row.target_month),
    activationStartDate,
    unitPrice: Number(row.unit_price || 0),
    capacity,
    registeredCount,
    availableSlots: Math.max(capacity - registeredCount, 0),
    pendingCount: Number(row.pending_count || 0),
    activatedCount: Number(row.activated_count || 0),
    totalCollected: Number(row.total_collected || 0),
    isActive: Boolean(row.is_active),
    activationOpen: getCurrentIsoDateInBogota() >= activationStartDate,
  };
}

function mapPromotionRegistrationRow(row) {
  return {
    id: Number(row.id),
    campaignId: Number(row.campaign_id),
    clientId: Number(row.client_id),
    movementId: Number(row.movement_id || 0),
    clientName: row.client_name || "",
    clientAlias: row.client_alias || "",
    documentNumber: row.document_number || "",
    phone: row.phone || "",
    paymentDate: normalizeDateOnly(row.payment_date),
    paymentMethod: row.current_payment_method || row.payment_method || "",
    amountPaid: Number(row.amount_paid || 0),
    status: row.status,
    activationDate: normalizeDateOnly(row.activation_date),
    notes: row.notes || "",
    registeredBy:
      row.registered_by_name || row.registered_by_username || "Sistema",
    activatedBy:
      row.activated_by_name || row.activated_by_username || "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function normalizeDateOnly(value) {
  if (!value) {
    return "";
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }

  const rawValue = String(value).trim();
  const rawMatch = rawValue.match(/^(\d{4}-\d{2}-\d{2})/);
  if (rawMatch) {
    return rawMatch[1];
  }

  const parsed = new Date(rawValue);
  if (Number.isNaN(parsed.getTime())) {
    return rawValue;
  }

  return parsed.toISOString().slice(0, 10);
}

function mapMovementRow(row) {
  const fecha = normalizeDateOnly(row.movement_date);

  return {
    id: row.id,
    linea: row.business_line,
    fecha,
    tipo: row.movement_type,
    categoria: row.category,
    businessProductId: Number(row.business_product_id || 0),
    cliente: row.client_name || "",
    descripcion: row.description,
    estadoPago: row.payment_status,
    medioPago: row.payment_method,
    valorTotal: Number(row.total_amount),
    abono: Number(row.paid_amount),
    saldoPendiente: Number(row.balance_due),
    flujoNeto: Number(row.cash_flow),
    inventoryProductId: Number(row.inventory_product_id || 0),
    inventoryQuantity: Number(row.inventory_quantity || 0),
    inventoryEffect: row.inventory_effect || "ninguno",
    ano: Number(row.year),
    mesNumero: Number(row.month_number),
    mesNombre: row.month_name,
    observaciones: row.notes || "",
    sourceSystem: row.source_system || "manual",
    externalReference: row.external_reference || "",
    registeredByUserId: Number(row.registered_by_user_id || 0),
    registeredBy:
      row.registered_by_name ||
      row.registered_by_username ||
      "Sistema / histórico",
    creadoEn: row.created_at,
    actualizadoEn: row.updated_at,
  };
}

function mapWodBusterPaymentRow(row, clientState) {
  const matchedClient = findWodBusterClientMatch(clientState, row);
  const paymentDate =
    row.paid_at instanceof Date
      ? formatDateInBogota(row.paid_at)
      : normalizeDateOnly(row.paid_at);
  const comparableClientNames = new Set(
    [row.client_name_raw, matchedClient?.full_name, matchedClient?.alias]
      .map((value) => normalizeComparableText(value))
      .filter(Boolean)
  );
  let rawMovementMatches = row.movement_matches;
  if (typeof rawMovementMatches === "string") {
    try {
      rawMovementMatches = JSON.parse(rawMovementMatches);
    } catch (_error) {
      rawMovementMatches = [];
    }
  }
  const movementMatches = (Array.isArray(rawMovementMatches)
    ? rawMovementMatches
    : []
  )
    .map((item) => ({
      id: Number(item.id || 0),
      movementDate: normalizeDateOnly(item.movementDate),
      clientName: item.clientName || "",
      description: item.description || "",
      paymentStatus: item.paymentStatus || "",
      paymentMethod: item.paymentMethod || "",
      totalAmount: Number(item.totalAmount || 0),
      paidAmount: Number(item.paidAmount || 0),
      balanceDue: Number(item.balanceDue || 0),
      sourceSystem: item.sourceSystem || "",
      registeredBy: item.registeredBy || "Sistema / histórico",
      dateDistance: Number(item.dateDistance || 0),
      clientMatch: comparableClientNames.has(
        normalizeComparableText(item.clientName)
      ),
    }))
    .filter((item) => item.id > 0)
    .sort(
      (left, right) =>
        Number(right.clientMatch) - Number(left.clientMatch) ||
        left.dateDistance - right.dateDistance ||
        right.id - left.id
    );
  const strongMatches = movementMatches.filter((item) => item.clientMatch);

  return {
    id: Number(row.id),
    status: row.status || "pending_review",
    paymentDate,
    paidAt: row.paid_at || null,
    amount: Number(row.amount || 0),
    originalPaymentMethod: row.payment_method_raw || "",
    clientName: row.client_name_raw || "",
    clientDocument: row.client_document_raw || "",
    clientEmail: row.client_email_raw || "",
    clientPhone: row.client_phone_raw || "",
    concept: row.concept_raw || "",
    issue: row.issue || "",
    matchedClientId: Number(matchedClient?.id || 0),
    matchedClientName: matchedClient?.full_name || "",
    movementId: Number(row.movement_id || 0),
    movementPaymentStatus: row.movement_payment_status || "",
    movementPaidAmount: Number(row.movement_paid_amount || 0),
    movementBalanceDue: Number(row.movement_balance_due || 0),
    movementPaymentMethod: row.movement_payment_method || "",
    movementCategory: row.movement_category || "",
    movementDate: normalizeDateOnly(row.linked_movement_date),
    movementClientName: row.linked_movement_client_name || "",
    movementDescription: row.linked_movement_description || "",
    movementTotalAmount: Number(row.linked_movement_total_amount || 0),
    movementSourceSystem: row.linked_movement_source_system || "",
    movementRegisteredBy: row.movement_registered_by_name || "",
    matchedExistingMovement:
      Boolean(row.movement_id) && row.linked_movement_source_system !== "wodbuster",
    movementMatches,
    recommendedMovementId:
      strongMatches.length === 1 ? Number(strongMatches[0].id) : 0,
    reviewedBy: row.reviewed_by_name || "",
    reviewedAt: row.reviewed_at || null,
    adminNotes: row.admin_notes || "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

function mapCollectionRow(row) {
  return {
    id: row.id,
    movementId: row.movement_id,
    collectionDate: normalizeDateOnly(row.collection_date),
    amount: Number(row.amount),
    paymentMethod: row.payment_method,
    notes: row.notes || "",
    registeredBy:
      row.registered_by_name ||
      row.registered_by_username ||
      "Sistema",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || row.created_at || null,
  };
}

function mapBoxTransferRow(row) {
  return {
    id: row.id,
    transferDate: normalizeDateOnly(row.transfer_date),
    sourcePaymentMethod: row.source_payment_method,
    targetPaymentMethod: row.target_payment_method,
    amount: Number(row.amount),
    notes: row.notes || "",
    registeredBy:
      row.registered_by_name ||
      row.registered_by_username ||
      "Sistema",
    createdAt: row.created_at || null,
  };
}

function mapAccountingDocumentRow(row) {
  return {
    id: row.id,
    accountingDate: normalizeDateOnly(row.accounting_date),
    businessLine: row.business_line,
    documentArea: row.document_area,
    documentType: row.document_type,
    reference: row.reference || "",
    notes: row.notes || "",
    originalName: row.original_name,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size || 0),
    uploadedBy:
      row.uploaded_by_name ||
      row.uploaded_by_username ||
      "Sistema",
    createdAt: row.created_at || null,
    fileUrl: `/api/accounting-documents/${row.id}/file`,
  };
}

function validateAccountingDocumentPayload(payload) {
  validateAccountingDocumentMetadataPayload(payload);

  if (!payload.originalName) {
    throw httpError(400, "Debes seleccionar un archivo.");
  }

  if (!payload.mimeType) {
    throw httpError(400, "El archivo no tiene un formato válido.");
  }

  if (!payload.fileDataBase64) {
    throw httpError(400, "El contenido del archivo es obligatorio.");
  }

  if (!Number.isFinite(payload.fileSize) || !(payload.fileSize > 0)) {
    throw httpError(400, "El tamaño del archivo no es válido.");
  }
}

function validateAccountingDocumentMetadataPayload(payload) {
  if (!payload.accountingDate) {
    throw httpError(400, "La fecha contable es obligatoria.");
  }

  if (!["Gimnasio", "Restaurante", "General"].includes(payload.businessLine)) {
    throw httpError(400, "La línea del documento no es válida.");
  }

  if (
    !["Venta", "Compra", "Gasto", "Impuesto", "Nomina", "Soporte", "Otro"].includes(
      payload.documentArea
    )
  ) {
    throw httpError(400, "El área del documento no es válida.");
  }

  if (!payload.documentType) {
    throw httpError(400, "El tipo de documento es obligatorio.");
  }
}

function mapAccountingDocumentRow(row) {
  return {
    id: row.id,
    accountingDate: normalizeDateOnly(row.accounting_date),
    businessLine: row.business_line,
    documentArea: row.document_area,
    documentType: row.document_type,
    reference: row.reference || "",
    notes: row.notes || "",
    originalName: row.original_name,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size || 0),
    uploadedBy:
      row.uploaded_by_name ||
      row.uploaded_by_username ||
      "Sistema",
    downloadCount: Number(row.download_count || 0),
    lastDownloadedAt: row.last_downloaded_at || null,
    lastDownloadedBy:
      row.last_downloaded_by_name ||
      row.last_downloaded_by_username ||
      "",
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || row.created_at || null,
    fileUrl: `/api/accounting-documents/${row.id}/file`,
  };
}

function decodeBase64FileData(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return Buffer.alloc(0);
  }

  const cleanValue = raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;
  return Buffer.from(cleanValue, "base64");
}

function sanitizeDownloadName(value) {
  return String(value || "")
    .replace(/[^\w\s.\-()]/g, "_")
    .replace(/\s+/g, " ")
    .trim() || "soporte-contable";
}

function resolvePaymentStatus(paidAmount, totalAmount) {
  if (paidAmount <= 0) {
    return "Pendiente";
  }

  if (paidAmount >= totalAmount) {
    return "Pagado";
  }

  return "Parcial";
}

function mapNotesRows(rows) {
  const notes = {
    daily: {},
    weekly: {},
  };

  rows.forEach((row) => {
    if (!notes[row.note_type]) {
      notes[row.note_type] = {};
    }

    notes[row.note_type][row.note_key] = row.content;
  });

  return notes;
}

async function assertMovementMutationAllowed(user, movementId) {
  if (!Number.isInteger(movementId) || movementId <= 0) {
    throw httpError(400, "Movimiento invalido.");
  }

  const linkedOrderResult = await query(
    `
      select id
      from merchandise_orders
      where movement_id = $1
        and status <> 'cancelado'
      limit 1
    `,
    [movementId]
  );
  if (linkedOrderResult.rows.length) {
    throw httpError(
      400,
      "Este movimiento pertenece a un pedido de prendas. Gestiona sus cambios desde el modulo Pedidos."
    );
  }

  if (user?.role !== "asistente_operativo") {
    return;
  }

  const recentResult = await query(
    `
      select id
      from movements
      where id = $1
        and created_at >= now() - interval '24 hours'
      limit 1
    `,
    [movementId]
  );

  if (recentResult.rows.length) {
    return;
  }

  const existsResult = await query(
    `
      select id
      from movements
      where id = $1
      limit 1
    `,
    [movementId]
  );

  if (!existsResult.rows.length) {
    throw httpError(404, "Movimiento no encontrado.");
  }

  throw httpError(
    403,
    "El asistente operativo solo puede modificar movimientos registrados en las ultimas 24 horas."
  );
}

async function listMerchandiseOrders(options = {}) {
  const orderId = Number(options.orderId || 0);
  const ordersResult = await query(
    `
      select
        mo.*,
        c.full_name as client_name,
        c.alias as client_alias,
        m.payment_status,
        m.payment_method,
        m.paid_amount,
        m.balance_due,
        coalesce(nullif(u.full_name, ''), u.username) as created_by_name
      from merchandise_orders mo
      join clients c
        on c.id = mo.client_id
      left join movements m
        on m.id = mo.movement_id
      join app_users u
        on u.id = mo.created_by_user_id
      where ($1::bigint <= 0 or mo.id = $1)
      order by mo.order_date desc, mo.created_at desc, mo.id desc
    `,
    [orderId]
  );

  if (!ordersResult.rows.length) {
    return [];
  }

  const orderIds = ordersResult.rows.map((row) => Number(row.id));
  const itemsResult = await query(
    `
      select
        moi.*,
        ip.name as inventory_product_name,
        ip.current_stock
      from merchandise_order_items moi
      left join inventory_products ip
        on ip.id = moi.inventory_product_id
      where moi.order_id = any($1::bigint[])
      order by moi.order_id asc, moi.id asc
    `,
    [orderIds]
  );
  const itemsByOrder = new Map();
  itemsResult.rows.forEach((row) => {
    const key = Number(row.order_id);
    const current = itemsByOrder.get(key) || [];
    current.push({
      id: Number(row.id),
      businessProductId: Number(row.business_product_id),
      inventoryProductId: Number(row.inventory_product_id || 0),
      inventoryProductName: row.inventory_product_name || "",
      productName: row.product_name || "",
      size: row.size_label || "",
      color: row.color_label || "",
      quantity: Number(row.quantity || 0),
      extraStockQuantity: Number(row.extra_stock_quantity || 0),
      unitPrice: Number(row.unit_price || 0),
      lineTotal: Number(
        (Number(row.quantity || 0) * Number(row.unit_price || 0)).toFixed(2)
      ),
      currentStock: Number(row.current_stock || 0),
    });
    itemsByOrder.set(key, current);
  });

  return ordersResult.rows.map((row) => ({
    id: Number(row.id),
    clientId: Number(row.client_id),
    clientName: row.client_name || "",
    clientAlias: row.client_alias || "",
    movementId: Number(row.movement_id || 0),
    orderDate: normalizeDateOnly(row.order_date),
    expectedDate: normalizeDateOnly(row.expected_date),
    status: row.status || "pedido",
    totalAmount: Number(row.total_amount || 0),
    paidAmount: Number(row.paid_amount || 0),
    balanceDue: Number(row.balance_due || 0),
    paymentStatus:
      row.status === "cancelado"
        ? "Cancelado"
        : row.payment_status ||
          derivePaymentStatus(row.total_amount, row.paid_amount || 0),
    paymentMethod: row.payment_method || "",
    notes: row.notes || "",
    createdBy: row.created_by_name || "Sistema",
    receivedAt: row.received_at || null,
    deliveredAt: row.delivered_at || null,
    cancelledAt: row.cancelled_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    items: itemsByOrder.get(Number(row.id)) || [],
  }));
}

async function getMerchandiseOrderById(orderId) {
  const orders = await listMerchandiseOrders({ orderId });
  if (!orders.length) {
    throw httpError(404, "Pedido no encontrado.");
  }
  return orders[0];
}

function buildMerchandiseOrderDescription(orderId, items, productsById) {
  const detail = items
    .map((item) => {
      const product = productsById.get(item.businessProductId);
      const variant = [
        item.size ? `Talla ${item.size}` : "",
        item.color,
      ]
        .filter(Boolean)
        .join(" ");
      return `${product?.name || "Prenda"}${variant ? ` ${variant}` : ""} x${item.quantity}`;
    })
    .join(", ");

  return `Pedido de prendas #${orderId}: ${detail}`.slice(0, 500);
}

function validateMerchandiseStatusTransition(orderRow, nextStatus) {
  const currentStatus = String(orderRow.status || "pedido");
  const allowedTransitions = {
    pedido: ["produccion", "recibido", "cancelado"],
    produccion: ["recibido", "cancelado"],
    recibido: ["entregado"],
    entregado: [],
    cancelado: [],
  };

  if (!(allowedTransitions[currentStatus] || []).includes(nextStatus)) {
    throw httpError(
      400,
      `El pedido no puede pasar de ${currentStatus} a ${nextStatus}.`
    );
  }
}

async function receiveMerchandiseOrder(client, orderRow, authUserId) {
  const itemsResult = await client.query(
    `
      select *
      from merchandise_order_items
      where order_id = $1
      order by id asc
      for update
    `,
    [orderRow.id]
  );

  for (const item of itemsResult.rows) {
    const inventoryProduct = await resolveMerchandiseInventoryProduct(
      client,
      item
    );
    const receivedQuantity =
      Number(item.quantity || 0) + Number(item.extra_stock_quantity || 0);

    await registerMerchandiseStockChange(client, {
      orderId: Number(orderRow.id),
      inventoryProduct,
      movementDate: normalizeDateOnly(new Date()),
      movementType: "entrada",
      quantity: receivedQuantity,
      reference: `Recepcion pedido de prendas #${orderRow.id}`,
      notes: [
        item.size_label ? `Talla ${item.size_label}` : "",
        item.color_label || "",
        Number(item.extra_stock_quantity || 0) > 0
          ? `${item.extra_stock_quantity} unidad(es) adicionales para inventario`
          : "",
      ]
        .filter(Boolean)
        .join(" | "),
      authUserId,
    });

    await client.query(
      `
        update merchandise_order_items
        set inventory_product_id = $2
        where id = $1
      `,
      [item.id, inventoryProduct.id]
    );
  }
}

async function deliverMerchandiseOrder(client, orderRow, authUserId) {
  const itemsResult = await client.query(
    `
      select
        moi.*,
        ip.*
      from merchandise_order_items moi
      join inventory_products ip
        on ip.id = moi.inventory_product_id
      where moi.order_id = $1
      order by moi.id asc
      for update of moi, ip
    `,
    [orderRow.id]
  );

  if (!itemsResult.rows.length) {
    throw httpError(
      400,
      "El pedido no tiene prendas recibidas para entregar."
    );
  }

  for (const item of itemsResult.rows) {
    await registerMerchandiseStockChange(client, {
      orderId: Number(orderRow.id),
      inventoryProduct: item,
      movementDate: normalizeDateOnly(new Date()),
      movementType: "salida",
      quantity: Number(item.quantity || 0),
      reference: `Entrega pedido de prendas #${orderRow.id}`,
      notes: [
        item.size_label ? `Talla ${item.size_label}` : "",
        item.color_label || "",
      ]
        .filter(Boolean)
        .join(" | "),
      authUserId,
    });
  }
}

async function resolveMerchandiseInventoryProduct(client, orderItem) {
  const productResult = await client.query(
    `
      select
        bp.*,
        ip.id as base_inventory_product_id,
        ip.area as base_area,
        ip.category as base_category,
        ip.unit_name as base_unit_name,
        ip.cost_price as base_cost_price
      from business_products bp
      left join inventory_products ip
        on ip.id = bp.inventory_product_id
      where bp.id = $1
      limit 1
    `,
    [orderItem.business_product_id]
  );
  if (!productResult.rows.length) {
    throw httpError(400, "No se encontro el producto relacionado con el pedido.");
  }

  const product = productResult.rows[0];
  const sizeLabel = String(orderItem.size_label || "").trim();
  const colorLabel = String(orderItem.color_label || "").trim();
  const sizeKey = normalizeMerchandiseVariantKey(sizeLabel);
  const colorKey = normalizeMerchandiseVariantKey(colorLabel);

  if (!sizeKey && !colorKey) {
    let inventoryProductId = Number(product.base_inventory_product_id || 0);
    if (!inventoryProductId) {
      const createdResult = await client.query(
        `
          insert into inventory_products (
            name,
            area,
            item_kind,
            tracks_stock,
            category,
            unit_name,
            current_stock,
            minimum_stock,
            cost_price,
            sale_price,
            notes,
            is_active
          )
          values ($1, $2, 'Producto de venta', true, $3, 'Unidad', 0, 0, 0, $4, $5, true)
          returning *
        `,
        [
          product.name,
          product.business_line === "Restaurante" ? "Restaurante" : "Gimnasio",
          product.category || "Mercancia Petit",
          Number(orderItem.unit_price || product.default_amount || 0),
          "Creado automaticamente desde pedidos de prendas.",
        ]
      );
      inventoryProductId = Number(createdResult.rows[0].id);
    }

    await client.query(
      `
        update inventory_products
        set
          tracks_stock = true,
          sale_price = case when sale_price > 0 then sale_price else $2 end,
          updated_at = now()
        where id = $1
      `,
      [inventoryProductId, Number(orderItem.unit_price || 0)]
    );
    await client.query(
      `
        update business_products
        set
          inventory_product_id = coalesce(inventory_product_id, $2),
          direct_inventory_product_id = coalesce(direct_inventory_product_id, $2),
          direct_inventory_quantity = case
            when direct_inventory_quantity > 0 then direct_inventory_quantity
            else 1
          end,
          updated_at = now()
        where id = $1
      `,
      [orderItem.business_product_id, inventoryProductId]
    );

    const inventoryResult = await client.query(
      `
        select *
        from inventory_products
        where id = $1
        for update
      `,
      [inventoryProductId]
    );
    return inventoryResult.rows[0];
  }

  const existingVariantResult = await client.query(
    `
      select ip.*
      from merchandise_product_variants mpv
      join inventory_products ip
        on ip.id = mpv.inventory_product_id
      where mpv.business_product_id = $1
        and mpv.size_key = $2
        and mpv.color_key = $3
      limit 1
      for update of ip
    `,
    [orderItem.business_product_id, sizeKey, colorKey]
  );
  if (existingVariantResult.rows.length) {
    return existingVariantResult.rows[0];
  }

  const variantParts = [
    product.name,
    sizeLabel ? `Talla ${sizeLabel}` : "",
    colorLabel,
  ].filter(Boolean);
  const variantName = variantParts.join(" - ");
  const inventoryResult = await client.query(
    `
      insert into inventory_products (
        name,
        area,
        item_kind,
        tracks_stock,
        category,
        unit_name,
        current_stock,
        minimum_stock,
        cost_price,
        sale_price,
        notes,
        is_active
      )
      values ($1, $2, 'Producto de venta', true, $3, 'Unidad', 0, 0, $4, $5, $6, true)
      returning *
    `,
    [
      variantName,
      product.base_area ||
        (product.business_line === "Restaurante" ? "Restaurante" : "Gimnasio"),
      product.base_category || product.category || "Mercancia Petit",
      Number(product.base_cost_price || 0),
      Number(orderItem.unit_price || product.default_amount || 0),
      `Variante generada desde pedidos: ${variantName}`,
    ]
  );
  const inventoryProduct = inventoryResult.rows[0];
  const salesProductResult = await client.query(
    `
      insert into business_products (
        name,
        business_line,
        inventory_product_id,
        item_type,
        category,
        default_amount,
        direct_inventory_product_id,
        direct_inventory_quantity,
        notes,
        is_active
      )
      values ($1, $2, $3, 'Producto', $4, $5, $3, 1, $6, true)
      returning id
    `,
    [
      variantName,
      product.business_line,
      inventoryProduct.id,
      product.category || "Mercancia Petit",
      Number(orderItem.unit_price || product.default_amount || 0),
      `Variante generada automaticamente desde pedidos del producto #${product.id}.`,
    ]
  );

  await client.query(
    `
      insert into merchandise_product_variants (
        business_product_id,
        inventory_product_id,
        sales_business_product_id,
        size_key,
        color_key,
        size_label,
        color_label
      )
      values ($1, $2, $3, $4, $5, $6, $7)
    `,
    [
      orderItem.business_product_id,
      inventoryProduct.id,
      salesProductResult.rows[0].id,
      sizeKey,
      colorKey,
      sizeLabel,
      colorLabel,
    ]
  );

  return inventoryProduct;
}

function normalizeMerchandiseVariantKey(value) {
  return String(value || "").trim().toLocaleLowerCase("es-CO");
}

async function registerMerchandiseStockChange(client, options) {
  const productResult = await client.query(
    `
      select *
      from inventory_products
      where id = $1
      for update
    `,
    [options.inventoryProduct.id]
  );
  if (!productResult.rows.length) {
    throw httpError(404, "Producto de inventario no encontrado.");
  }

  const product = productResult.rows[0];
  const stockBefore = Number(product.current_stock || 0);
  const direction = options.movementType === "entrada" ? 1 : -1;
  const stockAfter = Number(
    (stockBefore + direction * Number(options.quantity || 0)).toFixed(2)
  );
  if (stockAfter < 0) {
    throw httpError(
      400,
      `No hay existencias suficientes de ${product.name} para entregar el pedido.`
    );
  }

  await client.query(
    `
      insert into inventory_stock_movements (
        inventory_product_id,
        source_merchandise_order_id,
        movement_date,
        movement_type,
        quantity,
        unit_cost,
        stock_before,
        stock_after,
        reference,
        notes,
        registered_by_user_id
      )
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `,
    [
      product.id,
      options.orderId,
      options.movementDate,
      options.movementType,
      Number(options.quantity || 0),
      Number(product.cost_price || 0),
      stockBefore,
      stockAfter,
      options.reference || "",
      options.notes || "",
      options.authUserId,
    ]
  );
  await client.query(
    `
      update inventory_products
      set
        current_stock = $2,
        updated_at = now()
      where id = $1
    `,
    [product.id, stockAfter]
  );
}

async function listClients() {
  const result = await query(
    `
      select *
      from clients
      order by is_active desc, full_name asc, id asc
    `
  );

  return result.rows.map(mapClientRow);
}

async function readDecemberPromotion() {
  const campaignResult = await query(
    `
      select
        pc.*,
        count(pr.id)::integer as registered_count,
        count(pr.id) filter (
          where pr.status = 'pending_activation'
        )::integer as pending_count,
        count(pr.id) filter (
          where pr.status = 'activated'
        )::integer as activated_count,
        coalesce(sum(pr.amount_paid), 0) as total_collected
      from promotion_campaigns pc
      left join promotion_registrations pr
        on pr.campaign_id = pc.id
      where pc.code = $1
      group by pc.id
      limit 1
    `,
    [DECEMBER_PROMOTION_CODE]
  );

  if (!campaignResult.rows.length) {
    throw httpError(404, "La promoción de diciembre no está configurada.");
  }

  const registrationsResult = await query(
    `
      select
        pr.*,
        c.full_name as client_name,
        c.alias as client_alias,
        c.document_number,
        c.phone,
        coalesce(m.payment_method, pr.payment_method) as current_payment_method,
        coalesce(nullif(ru.full_name, ''), ru.username) as registered_by_name,
        ru.username as registered_by_username,
        coalesce(nullif(au.full_name, ''), au.username) as activated_by_name,
        au.username as activated_by_username
      from promotion_registrations pr
      join promotion_campaigns pc
        on pc.id = pr.campaign_id
      join clients c
        on c.id = pr.client_id
      left join movements m
        on m.id = pr.movement_id
      left join app_users ru
        on ru.id = pr.registered_by_user_id
      left join app_users au
        on au.id = pr.activated_by_user_id
      where pc.code = $1
      order by pr.payment_date desc, pr.created_at desc, pr.id desc
    `,
    [DECEMBER_PROMOTION_CODE]
  );

  return {
    campaign: mapPromotionCampaignRow(campaignResult.rows[0]),
    registrations: registrationsResult.rows.map(mapPromotionRegistrationRow),
  };
}

async function findClientByName(fullName, options = {}) {
  const excludeId = Number(options.excludeId || 0);
  const result = await query(
    `
      select *
      from clients
      where lower(full_name) = lower($1)
        and ($2::bigint <= 0 or id <> $2::bigint)
      limit 1
    `,
    [String(fullName || "").trim(), excludeId]
  );

  return result.rows[0] ? mapClientRow(result.rows[0]) : null;
}

function requireAdmin(req, res, next) {
  if (req.authUser?.role !== "administrador") {
    return res.status(403).json({
      error: "Solo el perfil administrador puede realizar esta operacion.",
    });
  }

  next();
}

function userHasAccountingAccess(user) {
  return ["administrador", "contador"].includes(user?.role);
}

function userHasOperationalWriteAccess(user) {
  return ["administrador", "asistente_operativo"].includes(user?.role);
}

function userHasWodBusterAccess(user) {
  return ["administrador", "asistente_operativo"].includes(user?.role);
}

function requireWodBusterAccess(req, res, next) {
  if (!userHasWodBusterAccess(req.authUser)) {
    return res.status(403).json({
      error: "Tu perfil no tiene acceso a la integración de WodBuster.",
    });
  }

  next();
}

function requireAccountingAccess(req, res, next) {
  if (!userHasAccountingAccess(req.authUser)) {
    return res.status(403).json({
      error: "Tu perfil no tiene acceso al módulo de contabilidad.",
    });
  }

  next();
}

function requireOperationalWriteAccess(req, res, next) {
  if (!userHasOperationalWriteAccess(req.authUser)) {
    return res.status(403).json({
      error: "Tu perfil no tiene permisos para modificar la operación.",
    });
  }

  next();
}

function programmerAccess(method, path) {
  if (method === "GET") return path === "/programming/bootstrap";
  if (method === "POST") return ["/auth/change-password", "/programming/programs", "/programming/exercises"].includes(path);
  if (method === "PUT") return /^\/programming\/(programs|exercises)\/\d+$/.test(path);
  return method === "PATCH" && /^\/programming\/(programs|exercises)\/\d+\/active$/.test(path);
}

function requireProgramEditor(req, res, next) {
  if (req.authUser?.role === "programador") return next();
  return requireProgrammingAccess(req, res, next);
}

function requireProgrammingAccess(req, res, next) {
  if (req.authUser?.role !== "administrador") {
    return res.status(403).json({
      error: "Tu perfil no tiene acceso al módulo de programación.",
    });
  }

  next();
}

function withRoleLabel(user) {
  if (!user) {
    return null;
  }

  return {
    ...user,
    roleLabel: roleLabel(user.role),
  };
}

async function readCurrentUser(req) {
  const token = getSessionTokenFromRequest(req);

  if (!token) {
    return null;
  }

  return getSessionUserFromToken(token);
}

function asyncHandler(handler) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      next(error);
    }
  };
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

app.use((error, _req, res, _next) => {
  const status = Number(error.status || 500);
  const message =
    status >= 500 && !error.expose
      ? "Ocurrio un error interno en el servidor."
      : error.message;

  if (status >= 500) {
    console.error(error);
  }

  res.status(status).json({ error: message });
});

async function start() {
  await checkConnection();
  await query(`
    create table if not exists box_balance_adjustments (
      id bigserial primary key,
      payment_method text not null,
      balance_before numeric(16, 2) not null,
      balance_after numeric(14, 2) not null check (balance_after >= 0),
      reason text not null check (length(trim(reason)) between 1 and 500),
      registered_by_user_id bigint not null references app_users(id),
      created_at timestamptz not null default now(),
      check (balance_before <> balance_after)
    )
  `);
  await query(`
    alter table inventory_stock_movements
      add column if not exists cost_before numeric(14, 2) not null default 0,
      add column if not exists cost_after numeric(14, 2) not null default 0
  `);
  await ensureClientRoleColumns();
  await ensureInventoryDecimalColumns();
  await query(require("node:fs").readFileSync(path.join(__dirname, "server", "cash-controls.sql"), "utf8"));
  await query(require("node:fs").readFileSync(path.join(__dirname, "server", "sports.sql"), "utf8"));
  await ensureUserActivitiesSchema();
  await ensureMerchandiseOrdersSchema();
  await ensureProgrammingExerciseFamiliesConstraint();
  await ensureWodBusterIntegrationSchema();
  await ensureBootstrapAdmin();

  app.listen(port, host, () => {
    console.log(`Servidor listo en http://${host}:${port}`);
  });
}

if (require.main === module) start().catch((error) => {
  console.error("No se pudo iniciar el servidor.");
  console.error(error.message);
  process.exit(1);
});

module.exports = app;

async function ensureClientRoleColumns() {
  await query(`
    alter table clients
      add column if not exists is_client boolean not null default true;

    alter table clients
      add column if not exists is_supplier boolean not null default false;

    update clients
    set is_client = true
    where coalesce(is_client, false) = false
      and coalesce(is_supplier, false) = false;

    do $$
    begin
      if not exists (
        select 1
        from pg_constraint
        where conname = 'clients_profile_check'
      ) then
        alter table clients
          add constraint clients_profile_check
          check (is_client or is_supplier);
      end if;
    end
    $$;
  `);
}

async function ensureInventoryDecimalColumns() {
  await query(`
    do $$
    begin
      if to_regclass('public.inventory_products') is not null then
        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_products'
            and column_name = 'current_stock'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_products
            alter column current_stock type numeric(14, 2)
            using round(current_stock::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_products'
            and column_name = 'minimum_stock'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_products
            alter column minimum_stock type numeric(14, 2)
            using round(minimum_stock::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_products'
            and column_name = 'cost_price'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_products
            alter column cost_price type numeric(14, 2)
            using round(cost_price::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_products'
            and column_name = 'sale_price'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_products
            alter column sale_price type numeric(14, 2)
            using round(sale_price::numeric, 2);
        end if;
      end if;

      if to_regclass('public.movements') is not null then
        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'movements'
            and column_name = 'inventory_quantity'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.movements
            alter column inventory_quantity type numeric(14, 2)
            using round(inventory_quantity::numeric, 2);
        end if;
      end if;

      if to_regclass('public.inventory_stock_movements') is not null then
        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_stock_movements'
            and column_name = 'quantity'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_stock_movements
            alter column quantity type numeric(14, 2)
            using round(quantity::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_stock_movements'
            and column_name = 'unit_cost'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_stock_movements
            alter column unit_cost type numeric(14, 2)
            using round(unit_cost::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_stock_movements'
            and column_name = 'stock_before'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_stock_movements
            alter column stock_before type numeric(14, 2)
            using round(stock_before::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'inventory_stock_movements'
            and column_name = 'stock_after'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.inventory_stock_movements
            alter column stock_after type numeric(14, 2)
            using round(stock_after::numeric, 2);
        end if;
      end if;

      if to_regclass('public.business_products') is not null then
        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'business_products'
            and column_name = 'default_amount'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.business_products
            alter column default_amount type numeric(14, 2)
            using round(default_amount::numeric, 2);
        end if;

        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'business_products'
            and column_name = 'direct_inventory_quantity'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.business_products
            alter column direct_inventory_quantity type numeric(14, 2)
            using round(direct_inventory_quantity::numeric, 2);
        end if;
      end if;

      if to_regclass('public.business_product_components') is not null then
        if exists (
          select 1
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'business_product_components'
            and column_name = 'quantity'
            and (data_type <> 'numeric' or coalesce(numeric_scale, -1) <> 2)
        ) then
          alter table public.business_product_components
            alter column quantity type numeric(14, 2)
            using round(quantity::numeric, 2);
        end if;
      end if;
    end
    $$;
  `);
}

async function ensureUserActivitiesSchema() {
  await query(`
    create table if not exists user_activities (
      id bigserial primary key,
      title text not null,
      description text not null default '',
      assigned_to_user_id bigint not null references app_users(id) on delete restrict,
      assigned_by_user_id bigint not null references app_users(id) on delete restrict,
      due_date date,
      priority text not null default 'Media' check (priority in ('Baja', 'Media', 'Alta')),
      status text not null default 'Pendiente' check (
        status in ('Pendiente', 'En gestion', 'Completada', 'Cancelada')
      ),
      result_notes text not null default '',
      completed_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    alter table user_activities
      add column if not exists description text not null default '';

    alter table user_activities
      add column if not exists result_notes text not null default '';

    alter table user_activities
      add column if not exists completed_at timestamptz;
  `);
}

async function ensureMerchandiseOrdersSchema() {
  await query(`
    create table if not exists merchandise_orders (
      id bigserial primary key,
      client_id bigint not null references clients(id) on delete restrict,
      movement_id bigint unique references movements(id) on delete set null,
      order_date date not null,
      expected_date date,
      status text not null default 'pedido' check (
        status in ('pedido', 'produccion', 'recibido', 'entregado', 'cancelado')
      ),
      total_amount numeric(14, 2) not null check (total_amount > 0),
      notes text not null default '',
      created_by_user_id bigint not null references app_users(id),
      received_at timestamptz,
      delivered_at timestamptz,
      cancelled_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table if not exists merchandise_order_items (
      id bigserial primary key,
      order_id bigint not null references merchandise_orders(id) on delete cascade,
      business_product_id bigint not null references business_products(id) on delete restrict,
      inventory_product_id bigint references inventory_products(id) on delete set null,
      product_name text not null,
      size_label text not null default '',
      color_label text not null default '',
      quantity integer not null check (quantity > 0),
      extra_stock_quantity integer not null default 0 check (extra_stock_quantity >= 0),
      unit_price numeric(14, 2) not null check (unit_price > 0),
      created_at timestamptz not null default now()
    );

    create table if not exists merchandise_product_variants (
      id bigserial primary key,
      business_product_id bigint not null references business_products(id) on delete cascade,
      inventory_product_id bigint not null unique references inventory_products(id) on delete cascade,
      sales_business_product_id bigint unique references business_products(id) on delete set null,
      size_key text not null default '',
      color_key text not null default '',
      size_label text not null default '',
      color_label text not null default '',
      created_at timestamptz not null default now(),
      unique (business_product_id, size_key, color_key)
    );

    alter table inventory_stock_movements
      add column if not exists source_merchandise_order_id bigint
      references merchandise_orders(id) on delete set null;

    create index if not exists merchandise_orders_status_idx
      on merchandise_orders(status, order_date desc, id desc);

    create index if not exists merchandise_order_items_order_idx
      on merchandise_order_items(order_id, id);
  `);
}

async function ensureProgrammingExerciseFamiliesConstraint() {
  await query(`
    do $$
    declare
      constraint_row record;
    begin
      if to_regclass('public.programming_exercises') is not null then
        for constraint_row in
          select conname
          from pg_constraint
          where conrelid = 'public.programming_exercises'::regclass
            and contype = 'c'
            and pg_get_constraintdef(oid) ilike '%family%'
        loop
          execute format(
            'alter table public.programming_exercises drop constraint %I',
            constraint_row.conname
          );
        end loop;

        alter table public.programming_exercises
          add constraint programming_exercises_family_check
          check (
            family in (
              'multiarticular_tren_inferior',
              'multiarticular_tren_superior',
              'aislado_por_musculo',
              'hyrox_oficial',
              'potencia_explosividad'
            )
          );
      end if;
    exception
      when duplicate_object then
        null;
    end
    $$;
  `);
}

async function ensureWodBusterIntegrationSchema() {
  await query(`
    alter table movements
      add column if not exists source_system text not null default 'manual';

    alter table movements
      add column if not exists external_reference text;

    create unique index if not exists movements_source_external_reference_idx
      on movements(source_system, external_reference)
      where external_reference is not null;

    create table if not exists wodbuster_payment_imports (
      id bigserial primary key,
      external_key text not null unique,
      external_payment_id text,
      movement_id bigint references movements(id) on delete set null,
      status text not null check (
        status in ('pending_review', 'imported', 'reversal', 'skipped', 'dismissed')
      ),
      paid_at timestamptz,
      amount numeric(14, 2) not null default 0,
      payment_method_raw text,
      client_name_raw text,
      client_document_raw text,
      client_email_raw text,
      client_phone_raw text,
      concept_raw text,
      issue text,
      raw_payload jsonb not null default '{}'::jsonb,
      fetched_by_user_id bigint not null references app_users(id),
      reviewed_by_user_id bigint references app_users(id),
      reviewed_at timestamptz,
      admin_notes text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    do $$
    begin
      if exists (
        select 1
        from information_schema.columns
        where table_schema = 'public'
          and table_name = 'wodbuster_payment_imports'
          and column_name = 'imported_by_user_id'
      ) and not exists (
        select 1
        from information_schema.columns
        where table_schema = 'public'
          and table_name = 'wodbuster_payment_imports'
          and column_name = 'fetched_by_user_id'
      ) then
        alter table wodbuster_payment_imports
          rename column imported_by_user_id to fetched_by_user_id;
      end if;
    end
    $$;

    alter table wodbuster_payment_imports
      add column if not exists client_document_raw text;

    alter table wodbuster_payment_imports
      add column if not exists client_email_raw text;

    alter table wodbuster_payment_imports
      add column if not exists client_phone_raw text;

    alter table wodbuster_payment_imports
      add column if not exists reviewed_by_user_id bigint references app_users(id);

    alter table wodbuster_payment_imports
      add column if not exists reviewed_at timestamptz;

    alter table wodbuster_payment_imports
      add column if not exists admin_notes text;

    alter table wodbuster_payment_imports
      drop constraint if exists wodbuster_payment_imports_status_check;

    alter table wodbuster_payment_imports
      add constraint wodbuster_payment_imports_status_check
      check (
        status in ('pending_review', 'imported', 'reversal', 'skipped', 'dismissed')
      );

    create index if not exists wodbuster_payment_imports_paid_at_idx
      on wodbuster_payment_imports(paid_at desc, id desc);
  `);
}

async function ensureBootstrapAdmin() {
  const totalUsersResult = await query(
    "select count(*)::integer as total from app_users"
  );
  const totalUsers = Number(totalUsersResult.rows[0]?.total || 0);

  if (totalUsers > 0) {
    return;
  }

  const username = String(process.env.BOOTSTRAP_ADMIN_USERNAME || "").trim();
  const password = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || "");
  const fullName = String(process.env.BOOTSTRAP_ADMIN_FULL_NAME || "").trim();

  if (!username || !password) {
    if (String(process.env.NODE_ENV || "").toLowerCase() === "production") {
      throw new Error(
        "No hay usuarios creados. Define BOOTSTRAP_ADMIN_USERNAME y BOOTSTRAP_ADMIN_PASSWORD para inicializar el primer administrador."
      );
    }

    console.warn(
      "No hay usuarios creados y no se definieron credenciales bootstrap. El sistema quedara sin acceso inicial hasta crear un usuario manualmente."
    );
    return;
  }

  await upsertAppUser({
    username,
    password,
    fullName,
    role: "administrador",
    mustChangePassword: true,
  });

  console.log(
    `Administrador inicial preparado: ${username}. Debe cambiar la contraseña en el primer ingreso.`
  );
}
