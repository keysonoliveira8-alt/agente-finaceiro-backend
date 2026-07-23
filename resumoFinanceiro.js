async function montarResumoFinanceiro(userId, supabase) {
  const hoje = new Date();
  const diaHoje = hoje.getDate();
  const inicioMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1).toISOString();
  const fimMes = new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0).toISOString();

  const { data: entradas } = await supabase
    .from('entradas')
    ..select('valor, observacao, data')
    .eq('user_id', userId)
    .gte('data', inicioMes)
    .lte('data', fimMes);

  const { data: saidas } = await supabase
    .from('saidas')
    ..select('valor, categoria, observacao, data')
    .eq('user_id', userId)
    .gte('data', inicioMes)
    .lte('data', fimMes);

  const { data: metas } = await supabase
    .from('metas')
    .select('titulo, valor_meta, valor_atual, data_limite')
    .eq('user_id', userId);

  const { data: gastosFixos } = await supabase
    .from('gastos_fixos')
    .select('nome, valor, dia_vencimento, pago_este_mes')
    .eq('user_id', userId);

  const totalEntradas = (entradas || []).reduce((s, e) => s + e.valor, 0);
  const totalSaidas = (saidas || []).reduce((s, s2) => s + s2.valor, 0);
  const saldo = totalEntradas - totalSaidas;

  const porCategoria = {};
  (saidas || []).forEach(s => {
    porCategoria[s.categoria] = (porCategoria[s.categoria] || 0) + s.valor;
  });
  const gastosPorCategoria = Object.entries(porCategoria)
    .sort((a, b) => b[1] - a[1])
    .map(([cat, val]) => `${cat}: R$${val.toFixed(2)}`)
    .join(', ');

  const pendentes = (gastosFixos || []).filter(g => !g.pago_este_mes);
  const totalPendente = pendentes.reduce((s, g) => s + g.valor, 0);
  const vencidos = pendentes.filter(g => g.dia_vencimento < diaHoje);
  const excedeSalario = totalPendente > totalEntradas;
console.log("DEBUG resumo:", { userId, totalEntradas, totalSaidas, qtdEntradas: (entradas||[]).length, qtdSaidas: (saidas||[]).length });
  return {
    textoResumo: `Entradas do mês: R$${totalEntradas.toFixed(2)}. Saídas registradas no mês: R$${totalSaidas.toFixed(2)}. Saldo: R$${saldo.toFixed(2)}.
Gastos por categoria: ${gastosPorCategoria || 'nenhum'}.
Metas: ${(metas || []).map(m => `${m.titulo} (R$${m.valor_atual}/R$${m.valor_meta})`).join('; ') || 'nenhuma cadastrada'}.
Gastos fixos ainda não pagos este mês (total R$${totalPendente.toFixed(2)}): ${pendentes.map(g => `${g.nome} R$${g.valor} (vence dia ${g.dia_vencimento}${g.dia_vencimento < diaHoje ? ', JÁ PASSOU' : ''})`).join('; ') || 'nenhum'}.
Gastos fixos com vencimento já passado e não pagos: ${vencidos.map(g => `${g.nome} R$${g.valor}`).join('; ') || 'nenhum'}.
Total de gastos fixos pendentes ultrapassa a renda do mês: ${excedeSalario ? 'SIM' : 'não'}.`
  };
}

module.exports = { montarResumoFinanceiro };
