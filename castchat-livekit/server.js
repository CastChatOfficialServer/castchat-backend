require("dotenv").config();

const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const admin = require("firebase-admin");

const {
  AccessToken,
  RoomServiceClient,
  WebhookReceiver
} = require("livekit-server-sdk");

const app = express();

/* =========================================================
   CONFIGURAÇÕES
========================================================= */

const PORT = process.env.PORT || 3000;
const LIVEKIT_URL = (process.env.LIVEKIT_URL || "").trim().replace(/\/+$/, "");
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;
const JWT_SECRET = process.env.JWT_SECRET;

const DJ_ROOM_ID = "dj-ac-club";
const DJ_ROOM_NAME = "dj-ac-club";

const MAX_DJ_SLOTS = 10;             // Host + 10 participantes nos slots
const INVITE_TTL_MS = 10 * 1000;     // Convite expira em 10 segundos
const MAX_CHAT_MESSAGE_LENGTH = 500;
const MAX_CHAT_HISTORY = 100;

const BOOST_PLANS = {
  mensal: { dias: 30, custo: 500 },
  anual: { dias: 365, custo: 2000 }
};

/* =========================================================
   FIREBASE ADMIN
========================================================= */

if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON não configurado.");
}

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;
const Timestamp = admin.firestore.Timestamp;

/* =========================================================
   VALIDAR CONFIGURAÇÕES
========================================================= */

if (!LIVEKIT_URL) throw new Error("LIVEKIT_URL não configurado.");
if (!LIVEKIT_API_KEY) throw new Error("LIVEKIT_API_KEY não configurado.");
if (!LIVEKIT_API_SECRET) throw new Error("LIVEKIT_API_SECRET não configurado.");

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET ausente ou muito curto. Utilize pelo menos 32 caracteres.");
}

/* =========================================================
   LIVEKIT
========================================================= */

const livekitHttpUrl = LIVEKIT_URL
  .replace(/^wss:/i, "https:")
  .replace(/^ws:/i, "http:");

const roomService = new RoomServiceClient(
  livekitHttpUrl,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET
);

const webhookReceiver = new WebhookReceiver(
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET
);

/* =========================================================
   HELPERS GERAIS
========================================================= */

function respostaErro(res, status, mensagem) {
  return res.status(status).json({ ok: false, error: mensagem });
}

function idParticipante(usuario) {
  return String(usuario?.uid || usuario?.perfilID || "");
}

function obterNomePerfil(perfil, fallback) {
  return String(
    perfil?.nickname ||
    perfil?.nome ||
    perfil?.name ||
    perfil?.username ||
    perfil?.displayName ||
    fallback ||
    "Usuário"
  );
}

function obterFotoPerfil(perfil) {
  return String(perfil?.avatarUpload || perfil?.foto || perfil?.avatar || "");
}

async function obterPerfilDJ(perfilID) {
  if (!perfilID) return null;

  const doc = await db.collection("usuarios").doc(String(perfilID)).get();
  return doc.exists ? doc.data() : null;
}

function normalizarSelos(perfil) {
  if (!perfil || typeof perfil !== "object") return [];

  const valores = [
    ...(Array.isArray(perfil.selos) ? perfil.selos : []),
    ...(Array.isArray(perfil.selo)
      ? perfil.selo
      : perfil.selo ? [perfil.selo] : [])
  ];

  return valores.map(item => {
    if (typeof item === "string") {
      return [item.toLowerCase().trim()];
    }

    if (item && typeof item === "object") {
      return [item.id, item.icon, item.nome, item.name]
        .filter(Boolean)
        .map(valor => String(valor).toLowerCase().trim());
    }

    return [];
  }).flat();
}

function temSeloDJ(perfil) {
  const selos = normalizarSelos(perfil);
  return selos.some(selo =>
    selo === "djacclub" ||
    selo === "ic_club_dj.png" ||
    selo === "ic_club_dj"
  );
}

function ehAdministradorDJ(perfilID, perfil) {
  return String(perfilID) === "10000" || temSeloDJ(perfil);
}

function participanteIsentoDoMute(perfilID, perfil, hostID, perfilHost) {
  const id = String(perfilID);
  const host = String(hostID || "");

  // O host nunca é afetado pelo mute coletivo.
  if (id === host) return true;

  // Se o host é DJ (e não o perfil 10000), o perfil 10000 é isento.
  if (host !== "10000" && temSeloDJ(perfilHost) && id === "10000") {
    return true;
  }

  // Se o host é o perfil 10000, todos os DJs são isentos.
  if (host === "10000" && temSeloDJ(perfil)) {
    return true;
  }

  return false;
}

async function obterNomeParticipante(perfilID, decoded) {
  const nomeToken =
    decoded?.name ||
    decoded?.nome ||
    decoded?.username ||
    decoded?.displayName;

  if (nomeToken) return String(nomeToken);

  const perfil = await obterPerfilDJ(perfilID);
  return obterNomePerfil(perfil, `Usuário ${perfilID}`);
}

function refSalaDJ() {
  return db.collection("salasDJ").doc(DJ_ROOM_ID);
}

function refConvitesDJ() {
  return refSalaDJ().collection("convites");
}

function refMensagensDJ() {
  return refSalaDJ().collection("mensagens");
}

async function usuarioEstaNaSala(perfilID) {
  const salaDoc = await refSalaDJ().get();
  if (!salaDoc.exists) return false;

  const sala = salaDoc.data();
  const host = String(sala.host || "");
  const usuarios = Array.isArray(sala.usuarios) ? sala.usuarios : [];

  return host === String(perfilID) ||
    usuarios.some(usuario => idParticipante(usuario) === String(perfilID));
}

async function gravarMensagemSistema(texto, nome = "DJ AC CLUB") {
  try {
    await refMensagensDJ().add({
      tipo: "sistema",
      texto: String(texto),
      nome,
      uid: "system",
      criadoEm: FieldValue.serverTimestamp(),
      criadoEmMs: Date.now()
    });
  } catch (error) {
    console.error("Erro ao gravar mensagem de sistema:", error.message);
  }
}

async function permissaoDePublicacao(perfilID, sala, perfil) {
  const hostID = String(sala.host || "");
  const perfilHost = hostID === String(perfilID)
    ? perfil
    : await obterPerfilDJ(hostID);

  const usuarios = Array.isArray(sala.usuarios) ? sala.usuarios : [];
  const membro = usuarios.find(item => idParticipante(item) === String(perfilID));
  const mutedIndividual = membro ? membro.muted !== false : false;

  const isentoColetivo = participanteIsentoDoMute(
    perfilID,
    perfil,
    hostID,
    perfilHost
  );

  const bloqueadoColetivo = sala.muteAll === true && !isentoColetivo;

  return {
    canPublish: !mutedIndividual && !bloqueadoColetivo,
    mutedIndividual,
    mutedByAdmin: bloqueadoColetivo,
    isentoColetivo
  };
}

async function atualizarPermissaoLiveKit(perfilID, sala) {
  const perfil = await obterPerfilDJ(perfilID);
  if (!perfil) throw new Error(`Perfil ${perfilID} não encontrado para atualizar áudio.`);

  const permissao = await permissaoDePublicacao(perfilID, sala, perfil);

  await roomService.updateParticipant(
    DJ_ROOM_NAME,
    String(perfilID),
    { permission: { canPublish: permissao.canPublish } }
  );

  return permissao;
}

/* =========================================================
   AUTENTICAÇÃO CASTCHAT
========================================================= */

function autenticarCastChat(req, res, next) {
  try {
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return respostaErro(res, 401, "Token CastChat ausente.");
    }

    const decoded = jwt.verify(authorization.substring(7), JWT_SECRET);
    const perfilID = String(decoded.uid || decoded.id || "").trim();

    if (!perfilID) {
      return respostaErro(res, 401, "Token sem UID ou ID do perfil.");
    }

    req.castchatUser = { ...decoded, perfilID };
    return next();
  } catch (error) {
    console.error("Erro de autenticação CastChat:", error.message);
    return respostaErro(res, 401, "Token CastChat inválido ou expirado.");
  }
}

/* =========================================================
   WEBHOOK LIVEKIT
   Deve ficar antes de express.json().
   Reaplica mute individual e coletivo quando alguém reconecta.
========================================================= */

app.use(cors());

app.post(
  "/webhook/livekit",
  express.raw({ type: "application/webhook+json" }),
  async (req, res) => {
    try {
      const authorization = req.get("Authorization");
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : "";

      const event = await webhookReceiver.receive(rawBody, authorization);

      if (
        event.event !== "participant_joined" ||
        !event.room ||
        event.room.name !== DJ_ROOM_NAME ||
        !event.participant
      ) {
        return res.status(200).json({ ok: true, ignored: true });
      }

      const participanteID = String(event.participant.identity || "");
      if (!participanteID) {
        return res.status(200).json({ ok: true, ignored: true });
      }

      const salaDoc = await refSalaDJ().get();
      if (!salaDoc.exists) {
        return res.status(200).json({ ok: true, ignored: true });
      }

      const sala = salaDoc.data();
      const hostID = String(sala.host || "");
      const usuarios = Array.isArray(sala.usuarios) ? sala.usuarios : [];

      const estaNaSala =
        participanteID === hostID ||
        usuarios.some(usuario => idParticipante(usuario) === participanteID);

      if (!estaNaSala) {
        return res.status(200).json({ ok: true, ignored: true });
      }

      const perfil = await obterPerfilDJ(participanteID);
      if (!perfil) {
        await roomService.updateParticipant(
          DJ_ROOM_NAME,
          participanteID,
          { permission: { canPublish: false } }
        );
        return res.status(200).json({ ok: true, muted: true, reason: "profile_missing" });
      }

      const permissao = await permissaoDePublicacao(participanteID, sala, perfil);

      await roomService.updateParticipant(
        DJ_ROOM_NAME,
        participanteID,
        { permission: { canPublish: permissao.canPublish } }
      );

      return res.status(200).json({
        ok: true,
        canPublish: permissao.canPublish,
        mutedIndividual: permissao.mutedIndividual,
        mutedByAdmin: permissao.mutedByAdmin
      });
    } catch (error) {
      console.error("Erro no webhook LiveKit:", error);
      return res.status(500).json({ ok: false, error: "Erro ao processar webhook." });
    }
  }
);

app.use(express.json({ limit: "2mb" }));

/* =========================================================
   HEALTH CHECK
========================================================= */

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "CastChat LiveKit API",
    status: "online"
  });
});

/* =========================================================
   TOKEN LIVEKIT DAS LIVES — ROTA ORIGINAL PRESERVADA
========================================================= */

app.post("/token", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const liveId = String(req.body.liveId || "").trim();

    if (!liveId) return respostaErro(res, 400, "liveId obrigatório.");

    const liveDoc = await db.collection("lives").doc(liveId).get();

    if (!liveDoc.exists) {
      return respostaErro(res, 404, "Live não encontrada.");
    }

    const live = liveDoc.data();

    if (live.ativa !== true) {
      return respostaErro(res, 403, "Esta live não está ativa.");
    }

    const hostUid = String(live.hostUid || "");
    const isHost = perfilID === hostUid;
    const roomName = String(live.roomName || liveId);
    const participantName = await obterNomeParticipante(perfilID, req.castchatUser);

    const accessToken = new AccessToken(
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
      { identity: perfilID, name: participantName, ttl: "2h" }
    );

    accessToken.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: isHost,
      canSubscribe: true,
      canPublishData: isHost
    });

    const token = await accessToken.toJwt();

    return res.json({
      ok: true,
      token,
      serverUrl: LIVEKIT_URL,
      roomName,
      perfilID,
      role: isHost ? "host" : "viewer"
    });
  } catch (error) {
    console.error("Erro ao gerar token LiveKit:", error);
    return respostaErro(res, 500, "Não foi possível gerar o token.");
  }
});

/* =========================================================
   DJ AC CLUB — ENTRAR
========================================================= */

app.post("/dj/join", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const perfil = await obterPerfilDJ(perfilID);

    if (!perfil) return respostaErro(res, 404, "Perfil CastChat não encontrado.");

    const ehAdmin = ehAdministradorDJ(perfilID, perfil);
    const nome = obterNomePerfil(perfil, `Usuário ${perfilID}`);
    const foto = obterFotoPerfil(perfil);
    const selos = normalizarSelos(perfil);
    const salaRef = refSalaDJ();

    const resultado = await db.runTransaction(async transaction => {
      const salaDoc = await transaction.get(salaRef);

      if (!salaDoc.exists && !ehAdmin) {
        throw new Error("CANAL_NAO_EXISTE");
      }

      const sala = salaDoc.exists
        ? salaDoc.data()
        : { host: "", usuarios: [], muteAll: false };

      let host = String(sala.host || "");
      let usuarios = Array.isArray(sala.usuarios) ? [...sala.usuarios] : [];

      // Remove eventual registro anterior antes de validar capacidade.
      usuarios = usuarios.filter(usuario => idParticipante(usuario) !== perfilID);

      if (!host) {
        if (!ehAdmin) throw new Error("AGUARDANDO_ADMIN");
        host = perfilID;
      }

      // O host fica fora dos dez slots.
      const ocupantesDosSlots = usuarios.filter(usuario => idParticipante(usuario) !== host);
      if (perfilID !== host && ocupantesDosSlots.length >= MAX_DJ_SLOTS) {
        throw new Error("SALA_CHEIA");
      }

      const participante = {
        uid: perfilID,
        nome,
        nickname: nome,
        foto,
        avatarUpload: foto,
        selos,
        muted: true,
        entrouEm: Timestamp.now()
      };

      usuarios.push(participante);

      transaction.set(salaRef, {
        host,
        usuarios,
        muteAll: sala.muteAll === true,
        atualizadoEm: FieldValue.serverTimestamp()
      }, { merge: true });

      return { host, muteAll: sala.muteAll === true, usuarios };
    });

    await gravarMensagemSistema(`${nome} Entrou`);

    return res.json({
      ok: true,
      perfilID,
      host: resultado.host,
      muteAll: resultado.muteAll,
      usuarios: resultado.usuarios
    });
  } catch (error) {
    const mensagens = {
      CANAL_NAO_EXISTE: "O canal ainda não foi criado por um administrador.",
      SALA_CHEIA: "O canal já possui 10 participantes nos slots.",
      AGUARDANDO_ADMIN: "Aguarde um administrador assumir o canal."
    };

    if (mensagens[error.message]) {
      return respostaErro(res, 403, mensagens[error.message]);
    }

    console.error("Erro ao entrar no DJ AC CLUB:", error);
    return respostaErro(res, 500, "Não foi possível entrar no canal.");
  }
});

/* =========================================================
   DJ AC CLUB — SAIR
========================================================= */

app.post("/dj/leave", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const salaRef = refSalaDJ();

    const resultado = await db.runTransaction(async transaction => {
      const salaDoc = await transaction.get(salaRef);
      if (!salaDoc.exists) return { removido: false, vazio: true };

      const sala = salaDoc.data();
      const anteriores = Array.isArray(sala.usuarios) ? sala.usuarios : [];
      const removidos = anteriores.filter(usuario => idParticipante(usuario) === perfilID);
      const usuarios = anteriores.filter(usuario => idParticipante(usuario) !== perfilID);

      if (!removidos.length && String(sala.host || "") !== perfilID) {
        return { removido: false, host: String(sala.host || ""), vazio: false };
      }

      if (usuarios.length === 0) {
        transaction.delete(salaRef);
        return { removido: true, host: null, vazio: true };
      }

      let host = String(sala.host || "");

      if (host === perfilID) {
        const proximoAdmin = usuarios.find(usuario =>
          idParticipante(usuario) === "10000" ||
          temSeloDJ({ selos: usuario.selos, selo: usuario.selo })
        );

        host = proximoAdmin ? idParticipante(proximoAdmin) : "";
      }

      transaction.update(salaRef, {
        usuarios,
        host,
        atualizadoEm: FieldValue.serverTimestamp()
      });

      return { removido: true, host, vazio: false };
    });

    if (resultado.removido) {
      const perfil = await obterPerfilDJ(perfilID);
      await gravarMensagemSistema(`${obterNomePerfil(perfil, `Usuário ${perfilID}`)} Saiu`);
    }

    try {
      await roomService.removeParticipant(DJ_ROOM_NAME, perfilID);
    } catch (error) {
      // Participante pode já estar desconectado do LiveKit.
      if (!/not found|does not exist|could not find/i.test(error.message || "")) {
        console.warn("Não foi possível remover participante do LiveKit:", error.message);
      }
    }

    return res.json({ ok: true, ...resultado });
  } catch (error) {
    console.error("Erro ao sair do DJ AC CLUB:", error);
    return respostaErro(res, 500, "Não foi possível sair do canal.");
  }
});

/* =========================================================
   DJ AC CLUB — TOKEN E PERMISSÕES INICIAIS
========================================================= */

app.post("/dj/token", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const salaDoc = await refSalaDJ().get();

    if (!salaDoc.exists) {
      return respostaErro(res, 404, "Sala DJ AC CLUB não encontrada.");
    }

    const sala = salaDoc.data();
    const hostID = String(sala.host || "");

    if (!hostID) {
      return respostaErro(res, 403, "A sala ainda não possui administrador.");
    }

    const usuarios = Array.isArray(sala.usuarios) ? sala.usuarios : [];
    const membro = usuarios.find(usuario => idParticipante(usuario) === perfilID);
    const ehHost = perfilID === hostID;

    if (!membro && !ehHost) {
      return respostaErro(res, 403, "Você não está autorizado a entrar nesta sala.");
    }

    const perfil = await obterPerfilDJ(perfilID);
    if (!perfil) return respostaErro(res, 404, "Perfil CastChat não encontrado.");

    const ehAdmin = ehAdministradorDJ(perfilID, perfil);

    if (ehHost && !ehAdmin) {
      return respostaErro(res, 403, "O host não possui autorização de administrador DJ.");
    }

    const permissao = await permissaoDePublicacao(perfilID, sala, perfil);
    const nome = obterNomePerfil(perfil, `Usuário ${perfilID}`);

    const accessToken = new AccessToken(
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
      { identity: perfilID, name: nome, ttl: "10m" }
    );

    accessToken.addGrant({
      roomJoin: true,
      room: DJ_ROOM_NAME,
      canPublish: permissao.canPublish,
      canSubscribe: true,
      canPublishData: true
    });

    const token = await accessToken.toJwt();

    return res.json({
      ok: true,
      token,
      serverUrl: LIVEKIT_URL,
      roomName: DJ_ROOM_NAME,
      perfilID,
      role: ehHost ? "host" : "participant",
      muteAll: sala.muteAll === true,
      muted: permissao.mutedIndividual,
      mutedByAdmin: permissao.mutedByAdmin,
      canPublish: permissao.canPublish
    });
  } catch (error) {
    console.error("Erro no token DJ:", error);
    return respostaErro(res, 500, "Não foi possível gerar o token DJ.");
  }
});

/* =========================================================
   DJ AC CLUB — MUTE INDIVIDUAL
   Body: { muted: true|false }
========================================================= */

app.post("/dj/mute", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;

    if (typeof req.body.muted !== "boolean") {
      return respostaErro(res, 400, "Informe muted como true ou false.");
    }

    const muted = req.body.muted;
    const salaRef = refSalaDJ();

    const salaAtualizada = await db.runTransaction(async transaction => {
      const salaDoc = await transaction.get(salaRef);
      if (!salaDoc.exists) throw new Error("SALA_NAO_ENCONTRADA");

      const sala = salaDoc.data();
      const usuarios = Array.isArray(sala.usuarios) ? [...sala.usuarios] : [];
      const indice = usuarios.findIndex(usuario => idParticipante(usuario) === perfilID);

      if (indice < 0 && String(sala.host || "") !== perfilID) {
        throw new Error("NAO_E_MEMBRO");
      }

      if (indice >= 0) {
        usuarios[indice] = { ...usuarios[indice], muted, muteAtualizadoEm: Timestamp.now() };
      }

      transaction.update(salaRef, {
        usuarios,
        atualizadoEm: FieldValue.serverTimestamp()
      });

      return { ...sala, usuarios };
    });

    let permissao = {
      canPublish: false,
      mutedIndividual: muted,
      mutedByAdmin: false
    };

    try {
      const perfil = await obterPerfilDJ(perfilID);
      permissao = await permissaoDePublicacao(perfilID, salaAtualizada, perfil);

      // Atualiza a permissão no servidor antes de o frontend tentar publicar áudio.
      await roomService.updateParticipant(
        DJ_ROOM_NAME,
        perfilID,
        { permission: { canPublish: permissao.canPublish } }
      );
    } catch (error) {
      // O participante pode ainda não estar conectado ao LiveKit.
      if (!/not found|does not exist|could not find/i.test(error.message || "")) {
        console.warn("Permissão individual será aplicada na conexão:", error.message);
      }
    }

    return res.json({
      ok: true,
      muted,
      canPublish: permissao.canPublish,
      mutedByAdmin: permissao.mutedByAdmin
    });
  } catch (error) {
    if (error.message === "SALA_NAO_ENCONTRADA") {
      return respostaErro(res, 404, "Sala DJ AC CLUB não encontrada.");
    }
    if (error.message === "NAO_E_MEMBRO") {
      return respostaErro(res, 403, "Você não está participando desta sala.");
    }

    console.error("Erro no mute individual DJ:", error);
    return respostaErro(res, 500, "Não foi possível alterar seu microfone.");
  }
});

/* =========================================================
   DJ AC CLUB — MUTE COLETIVO
========================================================= */

app.post("/dj/mute-all", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;

    if (typeof req.body.muted !== "boolean") {
      return respostaErro(res, 400, "Informe muted como true ou false.");
    }

    const muted = req.body.muted;
    const perfilAdmin = await obterPerfilDJ(perfilID);

    if (!ehAdministradorDJ(perfilID, perfilAdmin)) {
      return respostaErro(res, 403, "Você não possui permissão de administrador DJ.");
    }

    const salaRef = refSalaDJ();
    const salaDoc = await salaRef.get();

    if (!salaDoc.exists) {
      return respostaErro(res, 404, "Sala DJ AC CLUB não encontrada.");
    }

    const sala = salaDoc.data();
    const hostID = String(sala.host || "");
    const perfilHost = await obterPerfilDJ(hostID);

    await salaRef.update({
      muteAll: muted,
      muteAllUpdatedAt: FieldValue.serverTimestamp(),
      muteAllUpdatedBy: perfilID,
      atualizadoEm: FieldValue.serverTimestamp()
    });

    const salaAtualizada = { ...sala, muteAll: muted };
    const usuarios = Array.isArray(sala.usuarios) ? sala.usuarios : [];
    const membrosIDs = new Set(usuarios.map(idParticipante).filter(Boolean));

    if (hostID) membrosIDs.add(hostID);

    const atualizados = [];
    const falhas = [];
    const isentos = [];

    let participantesLiveKit = [];
    try {
      participantesLiveKit = await roomService.listParticipants(DJ_ROOM_NAME);
    } catch (error) {
      // A sala LiveKit pode ainda não ter sido criada.
      console.warn("Não foi possível listar participantes LiveKit:", error.message);
    }

    for (const participante of participantesLiveKit) {
      const participanteID = String(participante.identity || "");
      if (!membrosIDs.has(participanteID)) continue;

      try {
        const perfil = await obterPerfilDJ(participanteID);
        if (!perfil) throw new Error("Perfil não encontrado.");

        const permissao = await permissaoDePublicacao(
          participanteID,
          salaAtualizada,
          perfil
        );

        if (permissao.isentoColetivo) isentos.push(participanteID);

        await roomService.updateParticipant(
          DJ_ROOM_NAME,
          participanteID,
          { permission: { canPublish: permissao.canPublish } }
        );

        atualizados.push(participanteID);
      } catch (error) {
        console.error("Falha ao atualizar áudio de", participanteID, error.message);
        falhas.push(participanteID);
      }
    }

    // Lista isenções mesmo para membros temporariamente desconectados.
    for (const membroID of membrosIDs) {
      if (isentos.includes(membroID)) continue;

      const perfil = await obterPerfilDJ(membroID);
      if (!perfil) continue;

      const permissao = await permissaoDePublicacao(membroID, salaAtualizada, perfil);
      if (permissao.isentoColetivo) isentos.push(membroID);
    }

    return res.json({
      ok: falhas.length === 0,
      muted,
      atualizados,
      falhas,
      isentos
    });
  } catch (error) {
    console.error("Erro no mute coletivo DJ:", error);
    return respostaErro(res, 500, "Não foi possível alterar o mute coletivo.");
  }
});

/* =========================================================
   DJ AC CLUB — ENVIAR CONVITE
   Body: { convidadoID }
========================================================= */

app.post("/dj/invite", autenticarCastChat, async (req, res) => {
  try {
    const remetenteID = req.castchatUser.perfilID;
    const convidadoID = String(req.body.convidadoID || "").trim();

    if (!convidadoID) return respostaErro(res, 400, "convidadoID obrigatório.");
    if (convidadoID === remetenteID) {
      return respostaErro(res, 400, "Você não pode convidar a si mesmo.");
    }

    if (!(await usuarioEstaNaSala(remetenteID))) {
      return respostaErro(res, 403, "Você precisa estar na sala para enviar convites.");
    }

    const [perfilRemetente, perfilConvidado] = await Promise.all([
      obterPerfilDJ(remetenteID),
      obterPerfilDJ(convidadoID)
    ]);

    if (!perfilConvidado) {
      return respostaErro(res, 404, "O perfil convidado não foi encontrado.");
    }

    if (await usuarioEstaNaSala(convidadoID)) {
      return respostaErro(res, 409, "Essa pessoa já está na sala.");
    }

    const salaDoc = await refSalaDJ().get();
    const sala = salaDoc.exists ? salaDoc.data() : null;

    if (!sala) return respostaErro(res, 404, "Sala DJ AC CLUB não encontrada.");

    const hostID = String(sala.host || "");
    const usuarios = Array.isArray(sala.usuarios) ? sala.usuarios : [];
    const slots = usuarios.filter(usuario => idParticipante(usuario) !== hostID).length;

    if (slots >= MAX_DJ_SLOTS) {
      return respostaErro(res, 409, "A sala está cheia.");
    }

    const agora = Date.now();
    const existentes = await refConvitesDJ()
      .where("convidadoID", "==", convidadoID)
      .get();

    const conviteAtivo = existentes.docs.some(doc =>
      doc.data().status === "pendente" &&
      Number(doc.data().expiraEm || 0) > agora
    );

    if (conviteAtivo) {
      return respostaErro(res, 409, "Essa pessoa já possui um convite pendente.");
    }

    const nomeRemetente = obterNomePerfil(
      perfilRemetente,
      `Usuário ${remetenteID}`
    );

    const conviteRef = await refConvitesDJ().add({
      remetenteID,
      remetenteNome: nomeRemetente,
      remetenteFoto: obterFotoPerfil(perfilRemetente),
      convidadoID,
      convidadoNome: obterNomePerfil(perfilConvidado, `Usuário ${convidadoID}`),
      status: "pendente",
      criadoEm: FieldValue.serverTimestamp(),
      criadoEmMs: agora,
      expiraEm: agora + INVITE_TTL_MS
    });

    return res.json({
      ok: true,
      conviteID: conviteRef.id,
      expiraEm: agora + INVITE_TTL_MS
    });
  } catch (error) {
    console.error("Erro ao enviar convite DJ:", error);
    return respostaErro(res, 500, "Não foi possível enviar o convite.");
  }
});

/* =========================================================
   DJ AC CLUB — CONSULTAR CONVITES RECEBIDOS
   Retorna { convites: [...] }
========================================================= */

app.get("/dj/invites", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const agora = Date.now();

    const snapshot = await refConvitesDJ()
      .where("convidadoID", "==", perfilID)
      .get();

    const convites = [];

    for (const doc of snapshot.docs) {
      const convite = doc.data();

      if (convite.status !== "pendente") continue;

      if (Number(convite.expiraEm || 0) <= agora) {
        await doc.ref.update({
          status: "expirado",
          expiradoEm: FieldValue.serverTimestamp()
        }).catch(() => {});
        continue;
      }

      convites.push({
        id: doc.id,
        conviteID: doc.id,
        remetenteID: String(convite.remetenteID || ""),
        remetenteNome: String(convite.remetenteNome || "Usuário"),
        remetenteFoto: String(convite.remetenteFoto || ""),
        expiraEm: Number(convite.expiraEm || 0)
      });
    }

    return res.json({ ok: true, convites });
  } catch (error) {
    console.error("Erro ao consultar convites DJ:", error);
    return respostaErro(res, 500, "Não foi possível consultar os convites.");
  }
});

/* =========================================================
   DJ AC CLUB — ACEITAR / IGNORAR CONVITE
   Body: { conviteID, aceitar }
   Ao aceitar, o servidor inclui o usuário na sala antes do token.
========================================================= */

app.post("/dj/invite/respond", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const conviteID = String(req.body.conviteID || "").trim();
    const aceitar = req.body.aceitar === true;

    if (!conviteID) return respostaErro(res, 400, "conviteID obrigatório.");

    const conviteRef = refConvitesDJ().doc(conviteID);
    const salaRef = refSalaDJ();

    const resultado = await db.runTransaction(async transaction => {
      const conviteDoc = await transaction.get(conviteRef);

      if (!conviteDoc.exists) throw new Error("CONVITE_NAO_ENCONTRADO");

      const convite = conviteDoc.data();

      if (String(convite.convidadoID) !== perfilID) {
        throw new Error("CONVITE_NAO_E_SEU");
      }

      if (convite.status !== "pendente") {
        throw new Error("CONVITE_JA_RESPONDIDO");
      }

      if (Number(convite.expiraEm || 0) <= Date.now()) {
        transaction.update(conviteRef, {
          status: "expirado",
          expiradoEm: FieldValue.serverTimestamp()
        });
        return { expirado: true };
      }

      const salaDoc = await transaction.get(salaRef);

      if (!aceitar) {
        transaction.update(conviteRef, {
          status: "ignorado",
          respondidoEm: FieldValue.serverTimestamp()
        });
        return { aceito: false };
      }

      if (!salaDoc.exists) throw new Error("SALA_NAO_ENCONTRADA");

      const sala = salaDoc.data();
      const hostID = String(sala.host || "");
      let usuarios = Array.isArray(sala.usuarios) ? [...sala.usuarios] : [];

      if (hostID !== perfilID && !usuarios.some(usuario => idParticipante(usuario) === perfilID)) {
        const slots = usuarios.filter(usuario => idParticipante(usuario) !== hostID).length;

        if (slots >= MAX_DJ_SLOTS) throw new Error("SALA_CHEIA");

        usuarios.push({
          uid: perfilID,
          nome: String(convite.convidadoNome || `Usuário ${perfilID}`),
          nickname: String(convite.convidadoNome || `Usuário ${perfilID}`),
          foto: "",
          avatarUpload: "",
          selos: [],
          muted: true,
          entrouEm: Timestamp.now()
        });
      }

      transaction.update(salaRef, {
        usuarios,
        atualizadoEm: FieldValue.serverTimestamp()
      });

      transaction.update(conviteRef, {
        status: "aceito",
        respondidoEm: FieldValue.serverTimestamp()
      });

      return { aceito: true, host: hostID, usuarios };
    });

    if (resultado.expirado) {
      return respostaErro(res, 410, "Este convite expirou.");
    }

    if (resultado.aceito) {
      // Atualiza dados públicos do membro sem alterar saldo/campos do perfil.
      const perfil = await obterPerfilDJ(perfilID);
      if (perfil) {
        const salaDoc = await salaRef.get();
        if (salaDoc.exists) {
          const sala = salaDoc.data();
          const usuarios = (Array.isArray(sala.usuarios) ? sala.usuarios : []).map(usuario =>
            idParticipante(usuario) === perfilID
              ? {
                  ...usuario,
                  nome: obterNomePerfil(perfil, `Usuário ${perfilID}`),
                  nickname: obterNomePerfil(perfil, `Usuário ${perfilID}`),
                  foto: obterFotoPerfil(perfil),
                  avatarUpload: obterFotoPerfil(perfil),
                  selos: normalizarSelos(perfil)
                }
              : usuario
          );
          await salaRef.update({ usuarios });
        }
      }

      await gravarMensagemSistema(
        `${obterNomePerfil(perfil, `Usuário ${perfilID}`)} Entrou`
      );
    }

    return res.json({ ok: true, ...resultado });
  } catch (error) {
    const mensagens = {
      CONVITE_NAO_ENCONTRADO: [404, "Convite não encontrado."],
      CONVITE_NAO_E_SEU: [403, "Este convite não pertence a você."],
      CONVITE_JA_RESPONDIDO: [409, "Este convite já foi respondido."],
      CONVITE_EXPIRADO: [410, "Este convite expirou."],
      SALA_NAO_ENCONTRADA: [404, "Sala DJ AC CLUB não encontrada."],
      SALA_CHEIA: [409, "A sala está cheia."]
    };

    if (mensagens[error.message]) {
      return respostaErro(res, mensagens[error.message][0], mensagens[error.message][1]);
    }

    console.error("Erro ao responder convite DJ:", error);
    return respostaErro(res, 500, "Não foi possível responder ao convite.");
  }
});

/* =========================================================
   DJ AC CLUB — CHAT: LISTAR MENSAGENS
   Retorna { mensagens: [...] }
========================================================= */

app.get("/dj/messages", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;

    if (!(await usuarioEstaNaSala(perfilID))) {
      return respostaErro(res, 403, "Você precisa estar na sala para acessar o chat.");
    }

    const snapshot = await refMensagensDJ()
      .orderBy("criadoEm", "desc")
      .limit(MAX_CHAT_HISTORY)
      .get();

    const mensagens = snapshot.docs.map(doc => {
      const item = doc.data();
      return {
        id: doc.id,
        tipo: String(item.tipo || "mensagem"),
        texto: String(item.texto || ""),
        nome: String(item.nome || "Usuário"),
        uid: String(item.uid || ""),
        criadoEm: item.criadoEmMs || null
      };
    }).reverse();

    return res.json({ ok: true, mensagens });
  } catch (error) {
    console.error("Erro ao carregar chat DJ:", error);
    return respostaErro(res, 500, "Não foi possível carregar as mensagens.");
  }
});

/* =========================================================
   DJ AC CLUB — CHAT: ENVIAR MENSAGEM
   Body: { texto }
========================================================= */

app.post("/dj/messages", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const texto = String(req.body.texto || "").trim();

    if (!texto) return respostaErro(res, 400, "Digite uma mensagem.");
    if (texto.length > MAX_CHAT_MESSAGE_LENGTH) {
      return respostaErro(res, 400, `A mensagem pode ter no máximo ${MAX_CHAT_MESSAGE_LENGTH} caracteres.`);
    }

    if (!(await usuarioEstaNaSala(perfilID))) {
      return respostaErro(res, 403, "Você precisa estar na sala para enviar mensagens.");
    }

    const perfil = await obterPerfilDJ(perfilID);
    const nome = obterNomePerfil(perfil, `Usuário ${perfilID}`);

    const mensagemRef = await refMensagensDJ().add({
      tipo: "mensagem",
      texto,
      nome,
      uid: perfilID,
      criadoEm: FieldValue.serverTimestamp(),
      criadoEmMs: Date.now()
    });

    return res.json({
      ok: true,
      mensagem: {
        id: mensagemRef.id,
        tipo: "mensagem",
        texto,
        nome,
        uid: perfilID,
        criadoEm: Date.now()
      }
    });
  } catch (error) {
    console.error("Erro ao enviar mensagem DJ:", error);
    return respostaErro(res, 500, "Não foi possível enviar a mensagem.");
  }
});

/* =========================================================
   DJ AC CLUB — IMPULSO
   Body: { dias, custo, plano }
   Mensal: 30 dias / 500 Orbs
   Anual: 365 dias / 2000 Orbs
   Perfil 10000: gratuito e ilimitado
========================================================= */

app.post("/dj/boost", autenticarCastChat, async (req, res) => {
  try {
    const perfilID = req.castchatUser.perfilID;
    const diasSolicitados = Number(req.body.dias);
    const custoSolicitado = Number(req.body.custo);
    const planoSolicitado = String(req.body.plano || "").toLowerCase();

    let plano;

    if (
      planoSolicitado === "mensal" ||
      (diasSolicitados === 30 && custoSolicitado === 500)
    ) {
      plano = { nome: "mensal", ...BOOST_PLANS.mensal };
    } else if (
      planoSolicitado === "anual" ||
      (diasSolicitados === 365 && custoSolicitado === 2000)
    ) {
      plano = { nome: "anual", ...BOOST_PLANS.anual };
    } else {
      return respostaErro(res, 400, "Plano de impulso inválido.");
    }

    const perfilRef = db.collection("usuarios").doc(perfilID);
    const agora = Date.now();

    const resultado = await db.runTransaction(async transaction => {
      const perfilDoc = await transaction.get(perfilRef);
      if (!perfilDoc.exists) throw new Error("PERFIL_NAO_ENCONTRADO");

      const perfil = perfilDoc.data();

      if (perfilID === "10000") {
        return {
          gratuito: true,
          saldo: Number(perfil.discordOrbs || 0),
          expiraEm: null,
          plano: "ilimitado"
        };
      }

      const saldo = Number(perfil.discordOrbs || 0);

      if (!Number.isFinite(saldo) || saldo < plano.custo) {
        throw new Error("ORB_INSUFICIENTE");
      }

      let expiracaoAtual = 0;
      const valorExpiracao = perfil.boostExpiraEm;

      if (valorExpiracao && typeof valorExpiracao.toMillis === "function") {
        expiracaoAtual = valorExpiracao.toMillis();
      } else if (valorExpiracao) {
        const data = new Date(valorExpiracao).getTime();
        if (Number.isFinite(data)) expiracaoAtual = data;
      }

      const inicio = Math.max(agora, expiracaoAtual);
      const novaExpiracao = inicio + plano.dias * 24 * 60 * 60 * 1000;
      const novoSaldo = saldo - plano.custo;

      transaction.update(perfilRef, {
        discordOrbs: novoSaldo,
        boostAtivadoEm: Timestamp.fromMillis(agora),
        boostExpiraEm: Timestamp.fromMillis(novaExpiracao),
        boostPlano: plano.nome,
        boostDias: plano.dias,
        boostAtualizadoEm: FieldValue.serverTimestamp()
      });

      return {
        gratuito: false,
        saldo: novoSaldo,
        expiraEm: novaExpiracao,
        plano: plano.nome,
        dias: plano.dias,
        custo: plano.custo
      };
    });

    return res.json({ ok: true, ...resultado });
  } catch (error) {
    if (error.message === "PERFIL_NAO_ENCONTRADO") {
      return respostaErro(res, 404, "Perfil CastChat não encontrado.");
    }
    if (error.message === "ORB_INSUFICIENTE") {
      return respostaErro(res, 400, "Você não possui Orbs suficientes para esse impulso.");
    }

    console.error("Erro ao ativar impulso DJ:", error);
    return respostaErro(res, 500, "Não foi possível ativar o impulso.");
  }
});

/* =========================================================
   TRATAMENTO DE ROTAS NÃO ENCONTRADAS
========================================================= */

app.use((req, res) => {
  return res.status(404).json({
    ok: false,
    error: "Rota não encontrada."
  });
});

/* =========================================================
   TRATAMENTO GLOBAL DE ERROS
========================================================= */

app.use((error, req, res, next) => {
  console.error("Erro não tratado na API LiveKit:", error);
  if (res.headersSent) return next(error);

  return res.status(500).json({
    ok: false,
    error: "Erro interno do servidor."
  });
});

/* =========================================================
   INICIAR SERVIDOR
========================================================= */

app.listen(PORT, () => {
  console.log(`CastChat LiveKit API online na porta ${PORT}`);
  console.log(`LiveKit URL: ${LIVEKIT_URL}`);
});
