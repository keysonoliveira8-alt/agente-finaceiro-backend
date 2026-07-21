// billing.js
// Endpoints de assinatura (Stripe) — plugar no mesmo servidor do webhook do WhatsApp.
//
// Fluxo:
// 1. Usuário clica "Assinar Premium" no app -> POST /api/checkout
// 2. Criamos uma sessão de checkout no Stripe e devolvemos a URL
// 3. O app redireciona o usuário pra essa URL (Stripe cuida de Pix/cartão/boleto)
// 4. Quando o pagamento é confirmado, o Stripe chama nosso webhook (/webhook/stripe)
// 5. Atualizamos `usuarios.plano = "premium"` no banco
// 6. O app (e a IA do WhatsApp) já enxergam o novo plano na próxima consulta

const express = require("express");
const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");

const router = express.Router();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// ---------- 1. Criar sessão de checkout ----------
// Chamado pelo botão "Assinar Premium" do app.
router.post("/api/checkout", express.json(), async (req, res) => {
  const { userId } = req.body; // id do usuário logado no seu app
  let { data: usuario } = await supabase.from("usuarios").select("*").eq("id", userId).single();

  if (!usuario) {
    // Usuário logou pela primeira vez: busca o e-mail no Supabase Auth e cria a linha
    const { data: authUser } = await supabase.auth.admin.getUserById(userId);
    const email = authUser?.user?.email || null;
    const { data: novoUsuario, error: insertError } = await supabase
      .from("usuarios")
      .insert({ id: userId, email, plano: "gratuito" })
      .select()
      .single();
    if (insertError) return res.status(500).json({ error: "Erro ao criar usuário" });
    usuario = novoUsuario;
  }

  // Garante que o usuário tem um customer no Stripe (reaproveita se já existir)
  let stripeCustomerId = usuario.stripe_customer_id;
  if (!stripeCustomerId) {
    const customer = await stripe.customers.create({ email: usuario.email, metadata: { userId } });
    stripeCustomerId = customer.id;
    await supabase.from("usuarios").update({ stripe_customer_id: stripeCustomerId }).eq("id", userId);
  }

  // Atenção: boleto e Pix não são métodos "salvos" como o cartão, então a renovação
  // automática do mês seguinte pode falhar se o cliente não pagar a fatura gerada.
  // O Stripe reenvia a cobrança automaticamente por um tempo, mas para assinatura 100%
  // recorrente sem fricção, cartão é o método mais confiável — boleto/Pix funcionam
  // bem combinados com um webhook que avisa o usuário quando a fatura mensal for gerada.
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: stripeCustomerId,
    payment_method_types: ["card"],
    line_items: [{ price: process.env.STRIPE_PRICE_ID_PREMIUM, quantity: 1 }],
    success_url: `${process.env.APP_URL}`,
    cancel_url: `${process.env.APP_URL}`,
    metadata: { userId },
  });

  res.json({ url: session.url });
});
// ---------- 4. Garantir usuário na tabela usuarios (chamado no primeiro login) ----------
router.post("/api/ensure-user", express.json(), async (req, res) => {
  const { userId } = req.body;
  let { data: usuario } = await supabase.from("usuarios").select("*").eq("id", userId).single();

  if (!usuario) {
    const { data: authUser } = await supabase.auth.admin.getUserById(userId);
    const email = authUser?.user?.email || null;
    const { data: novoUsuario, error: insertError } = await supabase
      .from("usuarios")
      .upsert({ id: userId, email, plano: "gratuito" }, { onConflict: "id", ignoreDuplicates: true })
      .select()
      .single();
    if (insertError) return res.status(500).json({ error: "Erro ao criar usuário" });
    usuario = novoUsuario;

    // Se o upsert ignorou por já existir, busca de novo pra garantir que temos os dados
    if (!usuario) {
      const { data: usuarioExistente } = await supabase.from("usuarios").select("*").eq("id", userId).single();
      usuario = usuarioExistente;
    }
  }
  res.json({ ok: true, plano: usuario.plano });
});
// ---------- 2. Portal do cliente (cancelar / trocar cartão) ----------
router.post("/api/portal", express.json(), async (req, res) => {
  const { userId } = req.body;
  const { data: usuario } = await supabase.from("usuarios").select("stripe_customer_id").eq("id", userId).single();
  if (!usuario?.stripe_customer_id) return res.status(404).json({ error: "Assinatura não encontrada" });

  const portal = await stripe.billingPortal.sessions.create({
    customer: usuario.stripe_customer_id,
    return_url: `${process.env.APP_URL}/assinatura`,
  });
  res.json({ url: portal.url });
});

// ---------- 3. Webhook do Stripe (precisa do body "cru", sem JSON parse) ----------
router.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("Assinatura do webhook inválida:", err.message);
    return res.sendStatus(400);
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      await supabase.from("usuarios").update({ plano: "premium" }).eq("id", session.metadata.userId);
      break;
    }
    case "customer.subscription.deleted":
    case "customer.subscription.updated": {
      const sub = event.data.object;
      const ativo = sub.status === "active" || sub.status === "trialing";
      await supabase.from("usuarios").update({ plano: ativo ? "premium" : "gratuito" }).eq("stripe_customer_id", sub.customer);
      break;
    }
    case "invoice.payment_failed": {
      const invoice = event.data.object;
      // Opcional: avisar o usuário por e-mail ou WhatsApp que o pagamento falhou
      console.log("Pagamento falhou para o customer:", invoice.customer);
      break;
    }
  }

  res.sendStatus(200);
});

module.exports = router;
