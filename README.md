# Agente Financeiro — Backend

Este repositório contém só o servidor (Node/Express): webhook do WhatsApp com IA e checkout de assinatura (Stripe). Feito pra ser importado direto no Railway ou Render, sem precisar configurar "Root Directory".

## Deploy (Railway)

1. Suba estes arquivos pra um repositório novo no GitHub (ex: `agente-financeiro-backend`)
2. No Railway, **New Project → Deploy from GitHub repo** → selecione esse repositório
3. Ele detecta Node automaticamente
4. Em Variables, adicione todas as chaves do `.env.example` com seus valores reais
5. Depois do deploy, copie a URL pública gerada — ela é o `VITE_BACKEND_URL` que o app precisa

## Rodando localmente

```bash
npm install
cp .env.example .env   # preencher com suas chaves
npm run dev
```

## Documentação completa

- Integração com WhatsApp (Meta Cloud API): configurar `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` e o webhook em `/webhook`
- Assinatura (Stripe): configurar `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID_PREMIUM` e o webhook em `/webhook/stripe`
- Banco de dados: Supabase, com tabelas `usuarios`, `entradas`, `saidas`
