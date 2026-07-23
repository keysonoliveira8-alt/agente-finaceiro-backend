// server.js
// Webhook do WhatsApp Business (Meta Cloud API) -> IA (Claude) -> Banco de dados -> App
//
// Fluxo:
// 1. Usuário manda "Agente, gastei 35 no mercado" no WhatsApp
// 2. A Meta envia essa mensagem pro nosso webhook (POST /webhook)
// 3. Mandamos o texto pra IA (Claude) pedindo pra extrair valor/categoria/tipo/data
// 4. Salvamos a transação no banco (aqui: Supabase, mas pode ser qualquer banco)
// 5. Respondemos no WhatsApp confirmando o registro
// 6. O app lê do MESMO banco -> dashboard atualiza sozinho, sem precisar abrir o WhatsApp

const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const Anthropic = require("@anthropic-ai/sdk");
const { createClient } = require("@supabase/supabase-js");
const billingRouter = require("./billing");
const { montarResumoFinanceiro } = require("./resumoFinanceiro");
const app = express();
app.use(cors({ origin: process.env.APP_URL || "*" }));
app.use("/", billingRouter); // precisa vir antes do bodyParser.json() por causa do webhook do Stripe (body cru)
app.use(bodyParser.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN; // token da Meta Cloud API
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN; // você escolhe essa string
const { verificarVencimentos } = require('./notificacoes');
app.get('/api/cron/verificar-vencimentos', verificarVencimentos);
const CATEGORIAS_SAIDA = [
  "Alimentação", "Mercado", "Transporte", "Combustível", "Aluguel", "Energia",
  "Água", "Internet", "Cartão de crédito", "Empréstimos", "Assinaturas",
  "Saúde", "Educação", "Lazer", "Outros",
];
const CATEGORIAS_ENTRADA = [
  "Salário", "Freelances", "Vendas", "Pix recebido", "Dinheiro em espécie", "Outros ganhos",
];

// ---------- 1. Verificação do webhook (a Meta chama isso uma vez ao configurar) ----------
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// ---------- 2. Recebimento de mensagens ----------
app.post("/webhook", async (req, res) => {
  // Responde rápido pra Meta não reenviar o evento
  res.sendStatus(200);

  try {
    const entry = req.body.entry?.[0];
    const change = entry?.changes?.[0]?.value;
    const message = change?.messages?.[0];
    if (!message) return; // pode ser um evento de status (entregue/lido), ignoramos

    const from = message.from; // número do usuário
    const usuario = await getUsuarioPorTelefone(from);
    if (!usuario) {
      await sendWhatsAppMessage(from, "Esse número ainda não está vinculado a uma conta no Agente Financeiro. Cadastre-se no app primeiro.");
      return;
    }
    if (usuario.plano !== "premium") {
      await sendWhatsAppMessage(from, "O Assistente por WhatsApp é um recurso Premium. Assine no app para liberar esse acesso. 💜");
      return;
    }
    const userId = usuario.id;

    let texto = null;
    if (message.type === "text") {
      texto = message.text.body;
    } else if (message.type === "audio") {
      texto = await transcreverAudio(message.audio.id); // ver função abaixo
    } else {
      await sendWhatsAppMessage(from, "Por enquanto eu entendo apenas mensagens de texto ou áudio.");
      return;
    }

    const resultado = await interpretarMensagem(texto);

    if (resultado.tipo === "consulta") {
      const resposta = await responderConsulta(userId, resultado.pergunta);
      await sendWhatsAppMessage(from, resposta);
      return;
    }

    if (resultado.tipo === "entrada" || resultado.tipo === "saida") {
      await salvarTransacao(userId, resultado);
      const resumo = await montarResumoConfirmacao(userId, resultado);
      await sendWhatsAppMessage(from, resumo);
      return;
    }

    await sendWhatsAppMessage(from, "Não consegui entender essa mensagem. Pode reformular? Ex: 'Gastei 35 no mercado' ou 'Recebi 500 de PIX'.");
  } catch (err) {
    console.error("Erro processando mensagem do WhatsApp:", err);
  }
});

// ---------- 3. IA interpreta a mensagem ----------
async function interpretarMensagem(texto) {
  const hoje = new Date().toISOString().slice(0, 10);

  const response = await anthropic.messages.create({
    model: "claude-sonnet-5",
    max_tokens: 300,
    system: `Você extrai dados financeiros de mensagens de WhatsApp em português do Brasil.
Responda SOMENTE com um JSON válido, sem markdown, sem texto extra, no formato:

Para lançamentos:
{"tipo":"entrada"|"saida","valor":number,"categoria":string,"data":"YYYY-MM-DD","descricao":string}

Para perguntas, pedidos de dica, ou qualquer coisa que não seja um lançamento de entrada/saída (ex: "quanto tenho de saldo?", "quanto gastei hoje?", "como posso economizar?", "qual conta posso cortar?", "minhas contas vão estourar meu salário?", "me dá uma dica financeira", "o que você acha dos meus gastos?"):
{"tipo":"consulta","pergunta":string}

IMPORTANTE: se a mensagem não citar um valor específico gasto ou recebido (número + descrição), ela SEMPRE é "consulta", nunca "desconhecido". Só use "desconhecido" se a mensagem for completamente incompreensível ou fora do contexto financeiro.

Se não conseguir entender:
{"tipo":"desconhecido"}

Categorias de saída válidas: ${CATEGORIAS_SAIDA.join(", ")}.
Categorias de entrada válidas: ${CATEGORIAS_ENTRADA.join(", ")}.
Se a mensagem não citar data, use ${hoje}. Valor sempre em número, sem "R$".`,
    messages: [{ role: "user", content: texto }],
  });

  const raw = response.content.find((b) => b.type === "text")?.text ?? "{}";
  try {
    return JSON.parse(raw.replace(/```json|```/g, "").trim());
  } catch {
    return { tipo: "desconhecido" };
  }
}

// ---------- 4. Transcrição de áudio (Whisper, Deepgram, etc. — exemplo genérico) ----------
async function transcreverAudio(mediaId) {
  // 1. Buscar a URL do arquivo de áudio na API da Meta usando o mediaId
  const mediaRes = await fetch(`https://graph.facebook.com/v20.0/${mediaId}`, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
  });
  const { url } = await mediaRes.json();

  const audioRes = await fetch(url, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } });
  const audioBuffer = Buffer.from(await audioRes.arrayBuffer());

  // 2. Mandar pra um serviço de transcrição (troque pelo provedor que preferir)
  // Aqui é só um placeholder — plugue Whisper API, Deepgram, Google Speech-to-Text, etc.
  const transcricao = await transcreverComServicoExterno(audioBuffer);
  return transcricao;
}

async function transcreverComServicoExterno(audioBuffer) {
  throw new Error("Configure aqui seu provedor de transcrição de áudio (ex: OpenAI Whisper API, Deepgram).");
}

// ---------- 5. Banco de dados (Supabase como exemplo) ----------
async function getUsuarioPorTelefone(phone) {
  const { data } = await supabase.from("usuarios").select("id, plano").eq("telefone", phone).single();
  return data ?? null;
}

async function salvarTransacao(userId, t) {
  const tabela = t.tipo === "entrada" ? "entradas" : "saidas";
  await supabase.from(tabela).insert({
    user_id: userId,
    valor: t.valor,
    categoria: t.categoria,
    data: t.data,
    observacao: t.descricao,
    origem: "whatsapp",
  });
}

async function montarResumoConfirmacao(userId, t) {
  const saldo = await calcularSaldo(userId);
  const emoji = t.tipo === "entrada" ? "✅" : "✅";
  const label = t.tipo === "entrada" ? "Entrada" : "Gasto";
  return `${emoji} Registro realizado com sucesso.\n\n${label}: ${t.categoria}\nValor: R$${t.valor.toFixed(2)}\n\nSeu saldo atual é R$${saldo.toFixed(2)}.`;
}

async function calcularSaldo(userId) {
  const { data: entradas } = await supabase.from("entradas").select("valor").eq("user_id", userId);
  const { data: saidas } = await supabase.from("saidas").select("valor").eq("user_id", userId);
  const totalEntradas = (entradas || []).reduce((s, e) => s + e.valor, 0);
  const totalSaidas = (saidas || []).reduce((s, e) => s + e.valor, 0);
  return totalEntradas - totalSaidas;
}

async function responderConsulta(userId, pergunta) {
  const resumo = await montarResumoFinanceiro(userId, supabase);

  const systemPrompt = `Você é o Assistente do Agente Financeiro, um consultor financeiro pessoal direto, empático e prático, respondendo por WhatsApp/app em português do Brasil.
Você tem acesso aos dados financeiros reais do usuário nesse mês:

${resumo.textoResumo}

Regras:
- Se "Total de gastos fixos pendentes ultrapassa a renda do mês" for SIM, avise isso de forma clara, mostrando o quanto falta (pendente - entradas) e sugerindo prioridade de pagamento (vencidos primeiro).
- Quando pedirem dicas de economia ou "o que posso cortar", use os gastos por categoria reais e aponte 2-3 categorias específicas com valores, priorizando lazer/assinaturas/gastos não essenciais antes de essenciais (moradia, saúde, transporte).
- Sempre use os números reais do resumo acima, nunca invente valores.
- Seja direto, curto e prático — é uma resposta de WhatsApp, não um relatório. Evite listas genéricas de dicas que não usem os dados do usuário.
- Se a pergunta for fora do escopo financeiro, redirecione com gentileza.`;

  const response = await anthropic.messages.create({
    model: "claude-sonnet-5",
    max_tokens: 500,
    system: systemPrompt,
    messages: [{ role: "user", content: pergunta }],
  });

  const textBlock = response.content.find((b) => b.type === "text");
  return textBlock?.text ?? "Não consegui gerar uma resposta agora, tenta de novo.";
}

// ---------- 6. Enviar mensagem de volta pro WhatsApp ----------
async function sendWhatsAppMessage(to, body) {
  await fetch(`https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body },
    }),
  });
}

// ---------- Endpoint usado pelo app (aba Assistente) ----------
// O app NUNCA deve chamar a API da Anthropic direto do navegador — isso exigiria
// expor a ANTHROPIC_API_KEY no código do cliente. Por isso o app chama este endpoint,
// que roda no servidor (onde a chave fica segura) e devolve só a resposta pronta.
app.post("/api/assistente", async (req, res) => {
  try {
    const { userId, texto } = req.body;
    if (!userId || !texto) return res.status(400).json({ error: "userId e texto são obrigatórios" });
// Garante que o usuário existe na tabela usuarios (primeiro acesso)
    const { data: usuarioExistente } = await supabase.from("usuarios").select("id").eq("id", userId).single();
    if (!usuarioExistente) {
      const { data: authUser } = await supabase.auth.admin.getUserById(userId);
      const email = authUser?.user?.email || null;
      await supabase.from("usuarios").insert({ id: userId, email, plano: "gratuito" });
    }
    const resultado = await interpretarMensagem(texto);

    if (resultado.tipo === "entrada" || resultado.tipo === "saida") {
      await salvarTransacao(userId, resultado);
      const resposta = await montarResumoConfirmacao(userId, resultado);
      return res.json({ resposta, transacao: resultado });
    }
    if (resultado.tipo === "consulta") {
      const resposta = await responderConsulta(userId, resultado.pergunta);
      return res.json({ resposta });
    }
    return res.json({ resposta: "Não entendi direito 🤔 Pode reformular? Ex: \"paguei 90 de internet\" ou \"recebi meu salário de 3000\"." });
  } catch (err) {
    console.error("Erro no /api/assistente:", err);
    res.status(500).json({ error: "Erro ao processar a mensagem" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Webhook rodando na porta ${PORT}`));
