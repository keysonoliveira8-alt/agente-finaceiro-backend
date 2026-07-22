const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function diasAteVencimento(diaVencimento) {
  const hoje = new Date();
  const diaHoje = hoje.getDate();
  return diaVencimento - diaHoje;
}

async function enviarEmail(destino, assunto, html) {
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'Agente Financeiro <contato@agentefinanceiro.app.br>',
      to: destino,
      subject: assunto,
      html
    })
  });
}

async function verificarVencimentos(req, res) {
  const secretRecebido = req.headers['x-cron-secret'];
  if (secretRecebido !== process.env.CRON_SECRET) {
    return res.status(401).json({ erro: 'Não autorizado' });
  }

  const { data: gastos, error } = await supabase
    .from('gastos_fixos')
    .select('*')
    .eq('pago_este_mes', false);

  if (error) return res.status(500).json({ erro: error.message });

  let enviados = 0;

  for (const gasto of gastos) {
    const dias = diasAteVencimento(gasto.dia_vencimento);
    let situacao = null;

    if (dias === 3) situacao = 'aviso';
    else if (dias === 0) situacao = 'hoje';
    else if (dias < 0) situacao = 'vencida';

    if (!situacao) continue;

    const { data: userData } = await supabase.auth.admin.getUserById(gasto.user_id);
    const email = userData?.user?.email;
    if (!email) continue;

    const valorFormatado = Number(gasto.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

    let assunto, mensagem;
    if (situacao === 'aviso') {
      assunto = `Conta vencendo em 3 dias: ${gasto.nome}`;
      mensagem = `Sua conta <b>${gasto.nome}</b> no valor de <b>${valorFormatado}</b> vence em 3 dias.`;
    } else if (situacao === 'hoje') {
      assunto = `Conta vence hoje: ${gasto.nome}`;
      mensagem = `Sua conta <b>${gasto.nome}</b> no valor de <b>${valorFormatado}</b> vence hoje.`;
    } else {
      assunto = `Conta vencida: ${gasto.nome}`;
      mensagem = `Sua conta <b>${gasto.nome}</b> no valor de <b>${valorFormatado}</b> já está vencida.`;
    }

    await enviarEmail(email, assunto, `<p>${mensagem}</p><p>Acesse o Agente Financeiro para marcar como paga.</p>`);
    enviados++;
  }

  res.json({ sucesso: true, emails_enviados: enviados });
}

module.exports = { verificarVencimentos };
