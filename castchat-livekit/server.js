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

/* ========================================
   CONFIGURAÇÕES
======================================== */

const PORT = process.env.PORT || 3000;

const LIVEKIT_URL = (process.env.LIVEKIT_URL || "")
  .trim()
  .replace(/\/+$/, "");
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

const JWT_SECRET = process.env.JWT_SECRET;

const DJ_ROOM_ID = "dj-ac-club";
const DJ_ROOM_NAME = "dj-ac-club";

/* ========================================
   MIDDLEWARES
======================================== */

app.use(cors());

/* ========================================
   FIREBASE ADMIN
======================================== */

if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  throw new Error(
    "FIREBASE_SERVICE_ACCOUNT_JSON não configurado."
  );
}

const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON
);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

/* ========================================
   VALIDAR CONFIGURAÇÕES
======================================== */

if (!LIVEKIT_URL) {
  throw new Error("LIVEKIT_URL não configurado.");
}

if (!LIVEKIT_API_KEY) {
  throw new Error("LIVEKIT_API_KEY não configurado.");
}

if (!LIVEKIT_API_SECRET) {
  throw new Error("LIVEKIT_API_SECRET não configurado.");
}

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error(
    "JWT_SECRET ausente ou muito curto. Utilize pelo menos 32 caracteres."
  );
}

/* ========================================
   LIVEKIT ROOM SERVICE
======================================== */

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

/* ========================================
   WEBHOOK LIVEKIT
   Deve ficar ANTES do express.json()
======================================== */

app.post(
  "/webhook/livekit",
  express.raw({
    type: "application/webhook+json"
  }),
  async (req, res) => {
    try {
      const authorization = req.get("Authorization");

      const event = await webhookReceiver.receive(
        req.body.toString("utf8"),
        authorization
      );

      // Só precisamos tratar entradas na sala DJ.
      if (
        event.event !== "participant_joined" ||
        !event.room ||
        event.room.name !== DJ_ROOM_NAME ||
        !event.participant
      ) {
        return res.status(200).json({
          ok: true,
          ignored: true
        });
      }

      const participanteID = String(
        event.participant.identity || ""
      );

      if (!participanteID) {
        return res.status(200).json({
          ok: true,
          ignored: true
        });
      }

      const salaRef = db
        .collection("salasDJ")
        .doc(DJ_ROOM_ID);

      const salaDoc = await salaRef.get();

      if (!salaDoc.exists) {
        return res.status(200).json({
          ok: true,
          ignored: true
        });
      }

      const sala = salaDoc.data();

      // Se o mute coletivo estiver desligado, não faz nada.
      if (sala.muteAll !== true) {
        return res.status(200).json({
          ok: true,
          ignored: true
        });
      }

      const hostID = String(sala.host || "");

      const usuarios = Array.isArray(sala.usuarios)
        ? sala.usuarios
        : [];

      const estaNaSala = usuarios.some(usuario =>
        String(
          usuario.uid ||
          usuario.perfilID ||
          ""
        ) === participanteID
      );

      if (!estaNaSala && participanteID !== hostID) {
        return res.status(200).json({
          ok: true,
          ignored: true
        });
      }

      const perfil = await obterPerfilDJ(participanteID);
      const perfilHost = await obterPerfilDJ(hostID);

      const isento = participanteIsentoDoMute(
        participanteID,
        perfil,
        hostID,
        perfilHost
      );

      if (isento) {
        return res.status(200).json({
          ok: true,
          exempt: true
        });
      }

      // Impede que alguém reconecte e volte a publicar áudio.
      await roomService.updateParticipant(
        DJ_ROOM_NAME,
        participanteID,
        {
          permission: {
            canPublish: false
          }
        }
      );

      console.log(
        "Mute coletivo aplicado na reconexão:",
        participanteID
      );

      return res.status(200).json({
        ok: true,
        muted: true
      });

    } catch (error) {
      console.error(
        "Erro no webhook LiveKit:",
        error
      );

      return res.status(500).json({
        ok: false,
        error: "Erro ao processar webhook."
      });
    }
  }
);

/* ========================================
   JSON PARA AS DEMAIS ROTAS
======================================== */

app.use(express.json());

/* ========================================
   ROTA DE TESTE
======================================== */

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "CastChat LiveKit API",
    status: "online"
  });
});

/* ========================================
   AUTENTICAÇÃO CASTCHAT
======================================== */

function autenticarCastChat(req, res, next) {
  try {
    const authorization =
      req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        ok: false,
        error: "Token CastChat ausente."
      });
    }

    const token = authorization.substring(7);

    const decoded = jwt.verify(
      token,
      JWT_SECRET
    );

    const perfilID = String(
      decoded.uid || decoded.id || ""
    ).trim();

    if (!perfilID) {
      return res.status(401).json({
        ok: false,
        error: "Token sem UID ou ID do perfil."
      });
    }

    req.castchatUser = {
      ...decoded,
      perfilID
    };

    next();

  } catch (error) {
    console.error(
      "Erro de autenticação CastChat:",
      error.message
    );

    return res.status(401).json({
      ok: false,
      error: "Token CastChat inválido ou expirado."
    });
  }
}

/* ========================================
   OBTER NOME DO PARTICIPANTE
======================================== */

async function obterNomeParticipante(perfilID, decoded) {
  const nomeDoToken =
    decoded.name ||
    decoded.nome ||
    decoded.username ||
    decoded.displayName;

  if (nomeDoToken) {
    return String(nomeDoToken);
  }

  try {
    const perfilDoc = await db
      .collection("usuarios")
      .doc(String(perfilID))
      .get();

    if (perfilDoc.exists) {
      const perfil = perfilDoc.data();

      const nome =
        perfil.nickname ||
        perfil.nome ||
        perfil.name ||
        perfil.username ||
        perfil.displayName;

      if (nome) {
        return String(nome);
      }
    }

  } catch (error) {
    console.error(
      "Erro ao buscar nome do participante:",
      error.message
    );
  }

  return "Usuário " + perfilID;
}

/* ========================================
   GERAR TOKEN LIVEKIT
   ROTA ORIGINAL PRESERVADA
======================================== */

app.post(
  "/token",
  autenticarCastChat,
  async (req, res) => {
    try {
      const perfilID =
        req.castchatUser.perfilID;

      const liveId =
        String(req.body.liveId || "").trim();

      if (!liveId) {
        return res.status(400).json({
          ok: false,
          error: "liveId obrigatório."
        });
      }

      const liveRef = db
        .collection("lives")
        .doc(liveId);

      const liveDoc = await liveRef.get();

      if (!liveDoc.exists) {
        return res.status(404).json({
          ok: false,
          error: "Live não encontrada."
        });
      }

      const live = liveDoc.data();

      if (live.ativa !== true) {
        return res.status(403).json({
          ok: false,
          error: "Esta live não está ativa."
        });
      }

      const hostUid =
        String(live.hostUid || "");

      const isHost =
        perfilID === hostUid;

      const roomName =
        String(live.roomName || liveId);

      const participantName =
        await obterNomeParticipante(
          perfilID,
          req.castchatUser
        );

      const accessToken = new AccessToken(
        LIVEKIT_API_KEY,
        LIVEKIT_API_SECRET,
        {
          identity: perfilID,
          name: participantName,
          ttl: "2h"
        }
      );

      accessToken.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: isHost,
        canSubscribe: true,
        canPublishData: isHost
      });

      const token =
        await accessToken.toJwt();

      return res.json({
        ok: true,
        token,
        serverUrl: LIVEKIT_URL,
        roomName,
        perfilID,
        role: isHost ? "host" : "viewer"
      });

    } catch (error) {
      console.error(
        "Erro ao gerar token LiveKit:",
        error
      );

      return res.status(500).json({
        ok: false,
        error: "Não foi possível gerar o token."
      });
    }
  }
);

/* ========================================
   FUNÇÕES AUXILIARES DJ AC CLUB
======================================== */

function normalizarSelos(perfil) {
  if (!perfil || typeof perfil !== "object") {
    return [];
  }

  const valores = [
    ...(Array.isArray(perfil.selos)
      ? perfil.selos
      : []),

    ...(Array.isArray(perfil.selo)
      ? perfil.selo
      : perfil.selo
        ? [perfil.selo]
        : [])
  ];

  return valores.map(item => {
    if (typeof item === "string") {
      return [
        item.toLowerCase().trim()
      ];
    }

    if (item && typeof item === "object") {
      return [
        item.id,
        item.icon,
        item.nome,
        item.name
      ]
        .filter(Boolean)
        .map(valor =>
          String(valor).toLowerCase().trim()
        );
    }

    return [];
  }).flat();
}

function temSeloDJ(perfil) {
  const selos = normalizarSelos(perfil);

  return selos.some(selo =>
    selo === "djacclub" ||
    selo === "ic_club_dj.png"
  );
}

async function obterPerfilDJ(perfilID) {
  if (!perfilID) {
    return null;
  }

  const doc = await db
    .collection("usuarios")
    .doc(String(perfilID))
    .get();

  if (!doc.exists) {
    return null;
  }

  return doc.data();
}

/* ========================================
   VERIFICAR ISENÇÃO DO MUTE
======================================== */

function participanteIsentoDoMute(
  perfilID,
  perfil,
  hostID,
  perfilHost
) {
  const id = String(perfilID);
  const host = String(hostID);

  // O próprio administrador nunca é silenciado.
  if (id === host) {
    return true;
  }

  // Se o administrador for DJ, o perfil 10000 é isento.
  if (
    host !== "10000" &&
    temSeloDJ(perfilHost) &&
    id === "10000"
  ) {
    return true;
  }

  // Se o administrador for 10000, participantes DJ são isentos.
  if (
    host === "10000" &&
    temSeloDJ(perfil)
  ) {
    return true;
  }

  return false;
}


/* ========================================
   ROTA: ENTRAR NO DJ AC CLUB
======================================== */

app.post(
  "/dj/join",
  autenticarCastChat,
  async (req, res) => {
    try {
      const perfilID = req.castchatUser.perfilID;

      const perfil = await obterPerfilDJ(perfilID);

      if (!perfil) {
        return res.status(404).json({
          ok: false,
          error: "Perfil CastChat não encontrado."
        });
      }

      const ehAdministrador =
        perfilID === "10000" || temSeloDJ(perfil);

      const nome = String(
        perfil.nickname ||
        perfil.nome ||
        perfil.name ||
        "Usuário " + perfilID
      );

      const foto = String(
        perfil.avatarUpload ||
        perfil.foto ||
        ""
      );

      const selos = normalizarSelos(perfil);

      const salaRef = db
        .collection("salasDJ")
        .doc(DJ_ROOM_ID);

      const resultado = await db.runTransaction(
        async transaction => {
          const salaDoc = await transaction.get(salaRef);

          // Somente administrador pode criar o canal.
          if (!salaDoc.exists && !ehAdministrador) {
            throw new Error("CANAL_NAO_EXISTE");
          }

          const sala = salaDoc.exists
            ? salaDoc.data()
            : {
                host: null,
                usuarios: [],
                muteAll: false
              };

          let usuarios = Array.isArray(sala.usuarios)
            ? [...sala.usuarios]
            : [];

          usuarios = usuarios.filter(usuario =>
            String(usuario.uid || usuario.perfilID || "") !== perfilID
          );

          if (usuarios.length >= 10) {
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
            entrouEm: admin.firestore.Timestamp.now()
          };

          usuarios.push(participante);

          let host = String(sala.host || "");

          // Se o canal é novo, o criador autorizado vira host.
          // Se o canal existe sem host, somente um administrador pode assumir.
          if (!host) {
            if (!ehAdministrador) {
              throw new Error("AGUARDANDO_ADMIN");
            }

            host = perfilID;
          }

          transaction.set(
            salaRef,
            {
              host,
              usuarios,
              muteAll: sala.muteAll === true,
              atualizadoEm:
                admin.firestore.FieldValue.serverTimestamp()
            },
            { merge: true }
          );

          return {
            host,
            muteAll: sala.muteAll === true,
            usuarios
          };
        }
      );

      return res.json({
        ok: true,
        perfilID,
        host: resultado.host,
        muteAll: resultado.muteAll,
        usuarios: resultado.usuarios
      });

    } catch (error) {
      const mensagens = {
        CANAL_NAO_EXISTE:
          "O canal ainda não foi criado por um administrador.",
        SALA_CHEIA:
          "O canal já possui 10 participantes.",
        AGUARDANDO_ADMIN:
          "Aguarde um administrador assumir o canal."
      };

      const mensagem = mensagens[error.message];

      if (mensagem) {
        return res.status(403).json({
          ok: false,
          error: mensagem
        });
      }

      console.error("Erro ao entrar no DJ AC CLUB:", error);

      return res.status(500).json({
        ok: false,
        error: "Não foi possível entrar no canal."
      });
    }
  }
);

/* ========================================
   ROTA: SAIR DO DJ AC CLUB
======================================== */

app.post(
  "/dj/leave",
  autenticarCastChat,
  async (req, res) => {
    try {
      const perfilID = req.castchatUser.perfilID;

      const salaRef = db
        .collection("salasDJ")
        .doc(DJ_ROOM_ID);

      const resultado = await db.runTransaction(
        async transaction => {
          const salaDoc = await transaction.get(salaRef);

          if (!salaDoc.exists) {
            return { removido: false };
          }

          const sala = salaDoc.data();

          const usuarios = (
            Array.isArray(sala.usuarios)
              ? sala.usuarios
              : []
          ).filter(usuario =>
            String(usuario.uid || usuario.perfilID || "") !== perfilID
          );

          if (usuarios.length === 0) {
            transaction.delete(salaRef);

            return {
              removido: true,
              host: null,
              vazio: true
            };
          }

          let host = String(sala.host || "");

          // Se o host saiu, prioriza outro administrador presente.
          if (host === perfilID) {
            const proximoAdmin = usuarios.find(usuario =>
              String(usuario.uid || usuario.perfilID || "") === "10000" ||
              temSeloDJ({ selos: usuario.selos, selo: usuario.selo })
            );

            host = proximoAdmin
              ? String(proximoAdmin.uid || proximoAdmin.perfilID)
              : "";
          }

          transaction.update(salaRef, {
            usuarios,
            host,
            atualizadoEm:
              admin.firestore.FieldValue.serverTimestamp()
          });

          return {
            removido: true,
            host,
            vazio: false
          };
        }
      );

      return res.json({
        ok: true,
        ...resultado
      });

    } catch (error) {
      console.error("Erro ao sair do DJ AC CLUB:", error);

      return res.status(500).json({
        ok: false,
        error: "Não foi possível sair do canal."
      });
    }
  }
);


/* ========================================
   ROTA: TOKEN DJ AC CLUB
======================================== */

app.post(
  "/dj/token",
  autenticarCastChat,
  async (req, res) => {
    try {
      const perfilID =
        req.castchatUser.perfilID;

      const salaRef = db
        .collection("salasDJ")
        .doc(DJ_ROOM_ID);

      const salaDoc = await salaRef.get();

      if (!salaDoc.exists) {
        return res.status(404).json({
          ok: false,
          error: "Sala DJ AC CLUB não encontrada."
        });
      }

      const sala = salaDoc.data();
      const hostID = String(sala.host || "");

      if (!hostID) {
        return res.status(403).json({
          ok: false,
          error: "A sala ainda não possui administrador."
        });
      }

      const usuarios = Array.isArray(sala.usuarios)
        ? sala.usuarios
        : [];

      const estaNaSala = usuarios.some(usuario =>
        String(
          usuario.uid ||
          usuario.perfilID ||
          ""
        ) === perfilID
      );

      const ehHost = perfilID === hostID;

      if (!estaNaSala && !ehHost) {
        return res.status(403).json({
          ok: false,
          error: "Você não está autorizado a entrar nesta sala."
        });
      }

      const perfil = await obterPerfilDJ(perfilID);

      if (!perfil) {
        return res.status(404).json({
          ok: false,
          error: "Perfil CastChat não encontrado."
        });
      }

      const ehAdministrador =
        perfilID === "10000" ||
        temSeloDJ(perfil);

      if (ehHost && !ehAdministrador) {
        return res.status(403).json({
          ok: false,
          error: "O host não possui autorização de administrador DJ."
        });
      }

      const perfilHost =
        perfilID === hostID
          ? perfil
          : await obterPerfilDJ(hostID);

      const muteAll = sala.muteAll === true;

      const isento = participanteIsentoDoMute(
        perfilID,
        perfil,
        hostID,
        perfilHost
      );

      const podePublicar =
        !muteAll || isento;

      const nome =
        perfil.nickname ||
        perfil.nome ||
        perfil.name ||
        perfil.username ||
        "Usuário " + perfilID;

      const accessToken = new AccessToken(
        LIVEKIT_API_KEY,
        LIVEKIT_API_SECRET,
        {
          identity: perfilID,
          name: String(nome),

          // Token curto para limitar reconexões com permissões antigas.
          ttl: "10m"
        }
      );

      accessToken.addGrant({
        roomJoin: true,
        room: DJ_ROOM_NAME,
        canPublish: podePublicar,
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
        muteAll,
        mutedByAdmin: muteAll && !podePublicar
      });

    } catch (error) {
      console.error(
        "Erro no token DJ:",
        error
      );

      return res.status(500).json({
        ok: false,
        error: "Não foi possível gerar o token DJ."
      });
    }
  }
);

/* ========================================
   ROTA: MUTE / UNMUTE COLETIVO
======================================== */

app.post(
  "/dj/mute-all",
  autenticarCastChat,
  async (req, res) => {
    try {
      const perfilID =
        req.castchatUser.perfilID;

      if (typeof req.body.muted !== "boolean") {
        return res.status(400).json({
          ok: false,
          error: "Informe muted como true ou false."
        });
      }

      const muted = req.body.muted;

      const salaRef = db
        .collection("salasDJ")
        .doc(DJ_ROOM_ID);

      const salaDoc = await salaRef.get();

      if (!salaDoc.exists) {
        return res.status(404).json({
          ok: false,
          error: "Sala DJ AC CLUB não encontrada."
        });
      }

      const sala = salaDoc.data();
      const hostID = String(sala.host || "");

     const perfilAdmin = await obterPerfilDJ(perfilID);

if (
  !perfilAdmin ||
  (
    perfilID !== "10000" &&
    !temSeloDJ(perfilAdmin)
  )
) {
  return res.status(403).json({
    ok: false,
    error: "Você não possui permissão de administrador DJ."
  });
}

      if (
        !perfilAdmin ||
        (
          perfilID !== "10000" &&
          !temSeloDJ(perfilAdmin)
        )
      ) {
        return res.status(403).json({
          ok: false,
          error: "Você não possui permissão de administrador DJ."
        });
      }

      const perfilHost = perfilAdmin;

      const usuarios = Array.isArray(sala.usuarios)
        ? sala.usuarios
        : [];

      const membrosIDs = new Set(
        usuarios
          .map(usuario =>
            String(
              usuario.uid ||
              usuario.perfilID ||
              ""
            )
          )
          .filter(Boolean)
      );

      // Atualiza o estado persistente da sala.
      await salaRef.update({
        muteAll: muted,
        muteAllUpdatedAt:
          admin.firestore.FieldValue.serverTimestamp(),
        muteAllUpdatedBy: perfilID
      });

      const participantes =
        await roomService.listParticipants(
          DJ_ROOM_NAME
        );

      const atualizados = [];
      const falhas = [];
      const isentos = new Set([hostID]);

      for (const participante of participantes) {
        const participanteID =
          String(participante.identity);

        if (participanteID === hostID) {
          continue;
        }

        if (!membrosIDs.has(participanteID)) {
          continue;
        }

        const perfil =
          await obterPerfilDJ(participanteID);

        if (!perfil) {
          falhas.push(participanteID);
          continue;
        }

        const isento = participanteIsentoDoMute(
          participanteID,
          perfil,
          hostID,
          perfilHost
        );

        if (isento) {
          isentos.add(participanteID);
          continue;
        }

        try {
          await roomService.updateParticipant(
            DJ_ROOM_NAME,
            participanteID,
            {
              permission: {
                canPublish: !muted
              }
            }
          );

          atualizados.push(participanteID);

        } catch (error) {
          console.error(
            "Erro ao atualizar permissão DJ:",
            participanteID,
            error.message
          );

          falhas.push(participanteID);
        }
      }

      // Também identifica os isentos que não estão conectados agora.
      for (const membroID of membrosIDs) {
        if (membroID === hostID) {
          continue;
        }

        if (isentos.has(membroID)) {
          continue;
        }

        const perfil =
          await obterPerfilDJ(membroID);

        if (
          participanteIsentoDoMute(
            membroID,
            perfil,
            hostID,
            perfilHost
          )
        ) {
          isentos.add(membroID);
        }
      }

      if (falhas.length > 0) {
        return res.status(500).json({
          ok: false,
          muted,
          atualizados,
          falhas,
          isentos: Array.from(isentos),
          error: "O estado foi salvo, mas alguns participantes não puderam ser atualizados."
        });
      }

      return res.json({
        ok: true,
        muted,
        atualizados,
        isentos: Array.from(isentos)
      });

    } catch (error) {
      console.error(
        "Erro no mute coletivo DJ:",
        error
      );

      return res.status(500).json({
        ok: false,
        error: "Não foi possível alterar o mute coletivo."
      });
    }
  }
);

/* ========================================
   INICIAR SERVIDOR
======================================== */

app.listen(PORT, () => {
  console.log(
    "CastChat LiveKit API online na porta " + PORT
  );
});
