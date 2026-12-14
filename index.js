require('dotenv').config();

// Fuso horário padrão: os lembretes e as datas seguem o horário de Brasília,
// mesmo que o servidor esteja em UTC. Pode ser trocado pela variável TZ.
process.env.TZ = process.env.TZ || 'America/Sao_Paulo';
const FUSO_HORARIO = process.env.TZ;

const { Telegraf, Markup } = require('telegraf');
const axios = require('axios');
const cron = require('node-cron');
const Database = require('better-sqlite3');
const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');

// O Chromium do PDF cria um perfil temporário em os.tmpdir(). Na HyzeCloud o
// TMPDIR aponta para uma pasta que não existe: cria a pasta ou, se não der,
// usa ./tmp dentro do projeto.
try {
  fs.mkdirSync(os.tmpdir(), { recursive: true });
  fs.accessSync(os.tmpdir(), fs.constants.W_OK);
} catch (_) {
  process.env.TMPDIR = path.join(__dirname, 'tmp');
  fs.mkdirSync(process.env.TMPDIR, { recursive: true });
}

const bot = new Telegraf(process.env.BOT_TOKEN);
const db = new Database('suap_provas.db');
const SUAP_URL = process.env.SUAP_BASE_URL || 'https://suap.ifsul.edu.br';

// ==========================================
// 1. Banco de Dados SQLite
// ==========================================
db.exec(`
  CREATE TABLE IF NOT EXISTS usuarios (
    chat_id TEXT PRIMARY KEY,
    token_jwt TEXT,
    hora_padrao_lembrete TEXT DEFAULT '07:30'
  );

  CREATE TABLE IF NOT EXISTS avaliacoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    suap_id INTEGER,
    sigla TEXT,
    descricao TEXT,
    diario TEXT,
    data_avaliacao TEXT NOT NULL, -- YYYY-MM-DD
    hora_lembrete TEXT NOT NULL,  -- HH:MM
    notificado INTEGER DEFAULT 0,
    UNIQUE(chat_id, suap_id, data_avaliacao)
  );
`);

// Migração: bancos antigos não têm a coluna do refresh token
const colunasUsuarios = db.prepare('PRAGMA table_info(usuarios)').all().map((c) => c.name);
if (!colunasUsuarios.includes('refresh_token')) {
  db.exec('ALTER TABLE usuarios ADD COLUMN refresh_token TEXT');
}

// ==========================================
// 2. Funções de Apoio (SUAP & PDF Semântico)
// ==========================================

class SessaoExpiradaError extends Error {
  constructor() {
    super('Sessão do SUAP expirada');
    this.name = 'SessaoExpiradaError';
  }
}

function getUsuario(chatId) {
  return db.prepare('SELECT * FROM usuarios WHERE chat_id = ?').get(String(chatId));
}

// Renova o token de acesso usando o refresh token salvo no login.
// Chamadas simultâneas do mesmo usuário compartilham a mesma renovação.
const renovacoesEmAndamento = new Map();

function renovarToken(chatId) {
  chatId = String(chatId);
  if (renovacoesEmAndamento.has(chatId)) return renovacoesEmAndamento.get(chatId);

  const promessa = (async () => {
    const user = getUsuario(chatId);
    if (!user || !user.refresh_token) throw new SessaoExpiradaError();
    try {
      const res = await axios.post(`${SUAP_URL}/api/token/refresh`, { refresh: user.refresh_token }, { timeout: 20000 });
      const access = res.data && res.data.access;
      if (!access) throw new Error('Resposta sem token de acesso');
      const refresh = res.data.refresh || user.refresh_token;
      db.prepare('UPDATE usuarios SET token_jwt = ?, refresh_token = ? WHERE chat_id = ?').run(access, refresh, chatId);
      return access;
    } catch (_) {
      throw new SessaoExpiradaError();
    }
  })();

  renovacoesEmAndamento.set(chatId, promessa);
  promessa.finally(() => renovacoesEmAndamento.delete(chatId)).catch(() => {});
  return promessa;
}

// GET autenticado no SUAP: se o token tiver expirado (401), renova e tenta de novo
async function suapGet(chatId, caminho) {
  const user = getUsuario(chatId);
  if (!user || !user.token_jwt) throw new SessaoExpiradaError();

  const url = caminho.startsWith('http') ? caminho : `${SUAP_URL}${caminho}`;
  const requisitar = (token) =>
    axios.get(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 }).then((r) => r.data);

  try {
    return await requisitar(user.token_jwt);
  } catch (error) {
    if (!error.response || error.response.status !== 401) throw error;
    const novoToken = await renovarToken(chatId);
    try {
      return await requisitar(novoToken);
    } catch (erroNovo) {
      if (erroNovo.response && erroNovo.response.status === 401) throw new SessaoExpiradaError();
      throw erroNovo;
    }
  }
}

// Busca todas as páginas de um endpoint paginado ({ results, next })
async function suapGetTodos(chatId, caminho) {
  let dados = await suapGet(chatId, caminho);
  if (Array.isArray(dados)) return dados;
  if (!dados || !Array.isArray(dados.results)) return [];

  const itens = [...dados.results];
  let paginas = 1;
  while (dados.next && paginas < 20) {
    dados = await suapGet(chatId, dados.next);
    itens.push(...((dados && dados.results) || []));
    paginas++;
  }
  return itens;
}

// Semestres candidatos, do mais novo para o mais antigo: o semestre da data
// de hoje (jan–jul = 1, ago–dez = 2), o anterior e o mais recente que o SUAP
// lista em meus-periodos-letivos (essa lista às vezes não traz o semestre novo).
function compararPeriodos(a, b) {
  return Number(b.ano) - Number(a.ano) || Number(b.periodo) - Number(a.periodo);
}

async function periodosCandidatos(chatId) {
  const agora = new Date();
  const ano = agora.getFullYear();
  const atual = agora.getMonth() < 7 ? { ano, periodo: 1 } : { ano, periodo: 2 };
  const anterior = atual.periodo === 2 ? { ano, periodo: 1 } : { ano: ano - 1, periodo: 2 };
  const candidatos = [atual, anterior];

  try {
    const periodos = await suapGetTodos(chatId, '/api/ensino/meus-periodos-letivos/');
    const validos = periodos
      .filter((p) => p && p.ano_letivo && p.periodo_letivo)
      .map((p) => ({ ano: p.ano_letivo, periodo: p.periodo_letivo }))
      .sort(compararPeriodos);
    if (validos.length > 0) candidatos.push(validos[0]);
  } catch (error) {
    if (error instanceof SessaoExpiradaError) throw error;
    registrarErro('ERRO PERIODOS', error);
  }

  const vistos = new Set();
  return candidatos
    .map((p) => ({ ano: String(p.ano), periodo: String(p.periodo) }))
    .filter((p) => {
      const chave = `${p.ano}/${p.periodo}`;
      if (vistos.has(chave)) return false;
      vistos.add(chave);
      return true;
    })
    .sort(compararPeriodos);
}

// Lê "/comando <ano> <periodo>" e devolve { ano, periodo, disciplinas }.
// Sem argumentos, usa o semestre mais novo que tiver disciplinas.
// Devolve null se os argumentos forem inválidos.
async function obterBoletim(chatId, texto) {
  const args = texto.trim().split(/\s+/);
  if (args[1]) {
    if (!/^\d{4}$/.test(args[1]) || (args[2] && !/^\d$/.test(args[2]))) return null;
    const ano = args[1];
    const periodo = args[2] || '1';
    return { ano, periodo, disciplinas: await carregarDadosBoletim(chatId, ano, periodo) };
  }

  const candidatos = await periodosCandidatos(chatId);
  let ultimoErro = null;
  for (const { ano, periodo } of candidatos) {
    try {
      const disciplinas = await carregarDadosBoletim(chatId, ano, periodo);
      if (disciplinas.length > 0) return { ano, periodo, disciplinas };
    } catch (error) {
      if (error instanceof SessaoExpiradaError) throw error;
      ultimoErro = error;
    }
  }
  if (ultimoErro) throw ultimoErro;
  return { ano: candidatos[0].ano, periodo: candidatos[0].periodo, disciplinas: [] };
}

// Formata nota no padrão brasileiro (7.5 → "7,5"); vazio vira "—"
function formatarNota(valor) {
  if (valor === null || valor === undefined || valor === '') return '—';
  const numero = Number(String(valor).replace(',', '.'));
  if (Number.isNaN(numero)) return String(valor);
  return numero.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
}

function formatarPercentual(valor) {
  if (valor === null || valor === undefined || valor === '') return '—';
  const numero = Number(valor);
  if (Number.isNaN(numero)) return String(valor);
  return `${numero.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
}

function escaparMarkdown(texto) {
  return String(texto).replace(/([_*`\[])/g, '\\$1');
}

function escaparHtml(texto) {
  return String(texto)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function mensagemDeErro(error, acao) {
  if (error instanceof SessaoExpiradaError) {
    return '⚠️ Sua sessão no SUAP expirou. Faça login novamente com /login <matricula> <senha>.';
  }
  return `❌ Erro ao ${acao}. Tente novamente em alguns minutos.\n\nDetalhe técnico: ${detalheDoErro(error)}`;
}

// Resumo curto do erro para o usuário e completo para o log
function detalheDoErro(error) {
  if (error.description) return `Telegram: ${error.description}`.slice(0, 300);
  if (error.response && error.config) {
    const url = error.config.url ? error.config.url.replace(SUAP_URL, '') : '';
    const corpo = error.response.data && error.response.data.message ? ` — ${error.response.data.message}` : '';
    return `SUAP respondeu ${error.response.status} em ${url}${corpo}`.slice(0, 300);
  }
  if (error.code) return `${error.code} ${error.message}`.slice(0, 300);
  return String(error.message || error).slice(0, 300);
}

function registrarErro(rotulo, error) {
  const extra = error.description
    ? { telegram: error.description }
    : error.response
      ? { status: error.response.status, url: error.config && error.config.url, data: error.response.data }
      : '';
  console.error(`[${rotulo}]:`, error.message, extra ? JSON.stringify(extra).slice(0, 1000) : '');
}

// Divide textos longos em pedaços que cabem numa mensagem do Telegram (4096)
function dividirMensagem(texto, limite = 3900) {
  const partes = [];
  let atual = '';
  for (const bloco of texto.split('\n\n')) {
    if (atual && (atual.length + bloco.length + 2) > limite) {
      partes.push(atual);
      atual = '';
    }
    atual += (atual ? '\n\n' : '') + bloco;
  }
  if (atual) partes.push(atual);
  return partes;
}

// Dados do Aluno Logado
async function getPerfilAluno(chatId) {
  const data = await suapGet(chatId, '/api/rh/eu/');
  return {
    nome: data.nome_usual || data.nome_registro || data.nome || 'Aluno',
    matricula: data.identificacao || data.matricula || '',
    campus: data.campus || '',
    email: data.email || ''
  };
}

// Boletim real do SUAP: notas, média, faltas, frequência e situação.
// Tenta /api/ensino/meu-boletim; se ele falhar (o SUAP do IFSul responde 500)
// ou vier vazio, usa /api/ensino/diarios/{semestre}, que também traz as notas.
async function carregarDadosBoletim(chatId, ano, periodo) {
  try {
    const itens = await suapGetTodos(chatId, `/api/ensino/meu-boletim/${ano}/${periodo}/`);
    if (itens.length > 0) return itens.map(converterItemBoletim);
  } catch (error) {
    if (error instanceof SessaoExpiradaError) throw error;
    if (!error.response || error.response.status !== 404) registrarErro('ERRO MEU-BOLETIM (usando diários)', error);
  }
  return carregarDadosDiarios(chatId, ano, periodo);
}

function converterItemBoletim(item) {
  const quantidade = Math.min(Math.max(Number(item.quantidade_avaliacoes) || 0, 0), 4);
  const notas = [];
  for (let etapa = 1; etapa <= 4; etapa++) {
    const nota = item[`nota_etapa_${etapa}`] ? item[`nota_etapa_${etapa}`].nota : null;
    if (etapa <= quantidade || (nota !== null && nota !== undefined)) {
      notas.push({ rotulo: `N${etapa}`, nota });
    }
  }
  const notaFinal = item.nota_avaliacao_final ? item.nota_avaliacao_final.nota : null;
  if (notaFinal !== null && notaFinal !== undefined) notas.push({ rotulo: 'Av. Final', nota: notaFinal });

  return {
    nome: item.disciplina || item.codigo_diario || 'Disciplina',
    situacao: item.situacao || '—',
    faltas: Number(item.numero_faltas) || 0,
    frequencia: item.percentual_carga_horaria_frequentada,
    notas,
    media: item.media_final_disciplina ?? item.media_disciplina ?? null
  };
}

// O formato do "semestre" na URL não é documentado: tenta 2026.1, 2026_1 e 20261
async function carregarDadosDiarios(chatId, ano, periodo) {
  let ultimoErro = null;
  for (const semestre of [`${ano}.${periodo}`, `${ano}_${periodo}`, `${ano}${periodo}`]) {
    try {
      const diarios = await suapGetTodos(chatId, `/api/ensino/diarios/${semestre}/`);
      if (diarios.length > 0) return completarFaltas(chatId, diarios.map(converterDiario));
    } catch (error) {
      if (error instanceof SessaoExpiradaError) throw error;
      if (!error.response || error.response.status !== 404) ultimoErro = error;
    }
  }
  if (ultimoErro) throw ultimoErro;
  return [];
}

function converterDiario(diario) {
  const d = diario.disciplina || {};
  const notas = (Array.isArray(d.notas) ? d.notas : []).map((n) => ({ rotulo: n.tipo || 'Nota', nota: n.nota }));
  const medias = Array.isArray(d.medias) ? d.medias : [];
  // A última média é a média final; as outras (se houver) entram junto das notas
  medias.slice(0, -1).forEach((m) => notas.push({ rotulo: m.tipo || 'Média', nota: m.nota }));
  const mediaFinal = medias.length > 0 ? medias[medias.length - 1].nota : null;

  // Frequência pode vir como fração (0,95) ou percentual (95)
  let frequencia = d.frequencia;
  if (typeof frequencia === 'number' && frequencia > 0 && frequencia <= 1) frequencia *= 100;

  return {
    idDiario: diario.id,
    nome: d.descricao || d.sigla || 'Disciplina',
    situacao: (d.situacao && (d.situacao.rotulo || d.situacao.status)) || '—',
    faltas: Number(d.qtd_faltas) || 0,
    frequencia,
    notas,
    media: mediaFinal
  };
}

// O SUAP do IFSul manda qtd_faltas = 0 nos diários. Quando vier 0, soma as
// faltas aula por aula (/api/ensino/diarios/{id}/aulas/ ou, se falhar, a turma
// virtual) e recalcula a frequência a partir do total de aulas dadas.
async function completarFaltas(chatId, disciplinas) {
  await Promise.all(disciplinas.map(async (disc) => {
    if (disc.faltas > 0 || !disc.idDiario) return;
    const contagem = await contarFaltasPorAula(chatId, disc.idDiario);
    if (!contagem) {
      // Sem como contar: 0 falta e 0% são só os valores padrão, não dados reais
      disc.faltas = null;
      if (disc.frequencia === 0) disc.frequencia = null;
      return;
    }
    disc.faltas = contagem.faltas;
    if (contagem.totalAulas > 0) {
      disc.frequencia = ((contagem.totalAulas - contagem.faltas) / contagem.totalAulas) * 100;
    } else if (disc.frequencia === 0) {
      disc.frequencia = null;
    }
  }));
  return disciplinas;
}

async function contarFaltasPorAula(chatId, idDiario) {
  const somar = (aulas) => aulas.reduce(
    (acc, aula) => ({
      faltas: acc.faltas + (Number(aula.faltas) || 0),
      totalAulas: acc.totalAulas + (Number(aula.qtd_aulas ?? aula.quantidade) || 0)
    }),
    { faltas: 0, totalAulas: 0 }
  );

  try {
    const aulas = await suapGetTodos(chatId, `/api/ensino/diarios/${idDiario}/aulas/`);
    if (aulas.length > 0) return somar(aulas);
  } catch (error) {
    if (error instanceof SessaoExpiradaError) throw error;
    registrarErro(`ERRO AULAS DIARIO ${idDiario}`, error);
  }

  try {
    const turma = await suapGet(chatId, `/api/ensino/minha-turma-virtual/${idDiario}/`);
    if (turma && Array.isArray(turma.aulas) && turma.aulas.length > 0) return somar(turma.aulas);
  } catch (error) {
    if (error instanceof SessaoExpiradaError) throw error;
    registrarErro(`ERRO TURMA VIRTUAL ${idDiario}`, error);
  }
  return null;
}

function classeSituacao(situacao) {
  const s = String(situacao).toLowerCase();
  if (s.includes('reprov')) return 'status-reprovado';
  if (s.includes('aprov')) return 'status-aprovado';
  return '';
}

// Geração de PDF com Elemento Table Semântico Nativo para NVDA
async function gerarPdfTabelaSemantica({ aluno, matricula, campus, ano, periodo, disciplinas, totalFaltas }) {
  const dataFormatada = new Date().toLocaleDateString('pt-BR');
  const horaFormatada = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  // Uma coluna para cada tipo de nota que aparecer (N1, N2, Av. Final...), na ordem
  const rotulos = [];
  disciplinas.forEach((d) => d.notas.forEach((n) => { if (!rotulos.includes(n.rotulo)) rotulos.push(n.rotulo); }));

  const cabecalhoEtapas = rotulos.map((r) => `<th scope="col">${escaparHtml(r)}</th>`).join('');

  const linhasHtml = disciplinas
    .map((d) => {
      const celulasEtapas = rotulos.map((r) => {
        const nota = d.notas.find((n) => n.rotulo === r);
        return `<td>${formatarNota(nota ? nota.nota : null)}</td>`;
      }).join('');
      return `
      <tr>
        <th scope="row">${escaparHtml(d.nome)}</th>
        ${celulasEtapas}
        <td>${formatarNota(d.media)}</td>
        <td>${d.faltas ?? '—'}</td>
        <td>${formatarPercentual(d.frequencia)}</td>
        <td class="${classeSituacao(d.situacao)}">${escaparHtml(d.situacao)}</td>
      </tr>
    `;
    })
    .join('');

  const html = `
    <!DOCTYPE html>
    <html lang="pt-BR">
    <head>
      <meta charset="UTF-8">
      <title>Boletim Acadêmico ${ano}/${periodo} - ${escaparHtml(aluno)}</title>
      <style>
        body {
          font-family: Arial, Helvetica, sans-serif;
          margin: 25px;
          color: #000000;
          line-height: 1.4;
        }
        header {
          text-align: center;
          border-bottom: 2px solid #1b4332;
          padding-bottom: 10px;
          margin-bottom: 15px;
        }
        h1 {
          font-size: 15px;
          color: #1b4332;
          margin: 0 0 4px 0;
          text-transform: uppercase;
        }
        h2 {
          font-size: 13px;
          color: #2d6a4f;
          margin: 0;
        }
        .bloco-dados {
          border: 1px solid #94a3b8;
          padding: 10px 12px;
          margin-bottom: 15px;
          font-size: 11px;
        }
        .bloco-dados p {
          margin: 3px 0;
        }

        /* Tabela Estrita com Display Nativo de Tabela */
        table {
          display: table;
          width: 100%;
          border-collapse: collapse;
          margin-top: 10px;
          font-size: 11px;
        }
        caption {
          font-size: 13px;
          font-weight: bold;
          text-align: left;
          margin-bottom: 6px;
          color: #1b4332;
        }
        thead {
          display: table-header-group;
        }
        tbody {
          display: table-row-group;
        }
        tr {
          display: table-row;
        }
        th, td {
          display: table-cell;
          border: 1px solid #64748b;
          padding: 8px 10px;
          text-align: center;
          vertical-align: middle;
        }
        thead th {
          background-color: #2d6a4f;
          color: #ffffff;
          font-weight: bold;
        }
        tbody th {
          text-align: left;
          font-weight: normal;
        }
        tbody tr:nth-child(even) {
          background-color: #f8fafc;
        }
        .status-aprovado {
          color: #15803d;
          font-weight: bold;
        }
        .status-reprovado {
          color: #b91c1c;
          font-weight: bold;
        }
        .bloco-resumo {
          margin-top: 15px;
          border: 1px solid #1b4332;
          background-color: #f0fdf4;
          padding: 8px 12px;
          font-size: 11px;
          font-weight: bold;
        }
        footer {
          margin-top: 20px;
          border-top: 1px solid #cbd5e1;
          padding-top: 8px;
          text-align: center;
          font-size: 9px;
          color: #475569;
        }
      </style>
    </head>
    <body>
      <header role="banner">
        <h1>Instituto Federal de Educação, Ciência e Tecnologia Sul-Rio-Grandense</h1>
        <h2>Boletim Acadêmico — Semestre ${ano}/${periodo}</h2>
      </header>

      <main role="main">
        <section class="bloco-dados" aria-label="Identificação do Estudante">
          <p><strong>Estudante:</strong> ${escaparHtml(aluno)}</p>
          <p><strong>Matrícula:</strong> ${escaparHtml(matricula)}${campus ? ` | <strong>Câmpus:</strong> ${escaparHtml(campus)}` : ''}</p>
          <p><strong>Data de Emissão:</strong> ${dataFormatada} às ${horaFormatada}</p>
        </section>

        <table summary="Tabela com o desempenho acadêmico: disciplina, notas por etapa, média final, faltas, frequência e situação">
          <caption>Componentes Curriculares Cursados</caption>
          <thead>
            <tr>
              <th scope="col" style="text-align: left; width: 34%;">Disciplina</th>
              ${cabecalhoEtapas}
              <th scope="col">Média Final</th>
              <th scope="col">Faltas</th>
              <th scope="col">Frequência</th>
              <th scope="col">Situação</th>
            </tr>
          </thead>
          <tbody>
            ${linhasHtml}
          </tbody>
        </table>

        <section class="bloco-resumo" aria-label="Resumo Geral do Semestre">
          <p>Total de Disciplinas: ${disciplinas.length} | Total de Faltas no Semestre: ${totalFaltas} aulas</p>
        </section>
      </main>

      <footer role="contentinfo">
        <p>Documento gerado eletronicamente com dados do SUAP para simples conferência. Não substitui o boletim oficial.</p>
      </footer>
    </body>
    </html>
  `;

  return htmlParaPdf(html);
}

// Gera o PDF com o Chromium do Puppeteer e sempre fecha o navegador,
// mesmo se der erro (senão ficam processos do Chromium presos na memória)
async function htmlParaPdf(html) {
  // Flags para forçar o Chromium a exportar o PDF Tagged acessível para NVDA
  const browser = await puppeteer.launch({
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--export-tagged-pdf',
      '--enable-accessibility'
    ]
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({
      format: 'A4',
      margin: { top: '20px', right: '20px', bottom: '20px', left: '20px' },
      printBackground: true
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close().catch(() => {});
  }
}

// ==========================================
// 3. Comandos do Telegram
// ==========================================

bot.start((ctx) => {
  ctx.reply(
    `🎓 *SUAP Bot — Gestão Acadêmica e Lembretes*\n\n` +
    `Comandos disponíveis:\n` +
    `• \`/login <matricula> <senha>\` — Conectar conta do SUAP\n` +
    `• \`/boletim\` — Ver notas do semestre atual (ou \`/boletim <ano> <periodo>\`)\n` +
    `• \`/boletim_pdf\` — Baixar o Boletim em PDF Acessível\n` +
    `• \`/sincronizar\` — Buscar avaliações no SUAP\n` +
    `• \`/add <Matéria> | <DD/MM/AAAA> | <HH:MM>\` — Cadastrar prova manual\n` +
    `• \`/provas\` — Ver avaliações cadastradas\n` +
    `• \`/horario <HH:MM>\` — Ajustar horário dos avisos\n` +
    `• \`/logout\` — Desconectar conta`,
    { parse_mode: 'Markdown' }
  );
});

// Login
bot.command('login', async (ctx) => {
  const [_, username, password] = ctx.message.text.trim().split(/\s+/);

  if (!username || !password) {
    return ctx.reply('⚠️ Use: `/login <matricula> <senha>`', { parse_mode: 'Markdown' });
  }

  try {
    await ctx.deleteMessage(ctx.message.message_id);
  } catch (_) {}

  const waitMsg = await ctx.reply('🔐 Autenticando no SUAP...');

  try {
    const res = await axios.post(`${SUAP_URL}/api/token/pair`, { username, password }, { timeout: 20000 });
    const accessToken = res.data.access;
    const refreshToken = res.data.refresh || null;

    db.prepare(`
      INSERT INTO usuarios (chat_id, token_jwt, refresh_token)
      VALUES (?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET token_jwt = excluded.token_jwt, refresh_token = excluded.refresh_token
    `).run(ctx.chat.id.toString(), accessToken, refreshToken);

    const perfil = await getPerfilAluno(ctx.chat.id);

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      waitMsg.message_id,
      null,
      `✅ <b>Bem-vindo(a), ${escaparHtml(perfil.nome)}!</b>\nSua conta do SUAP foi conectada com sucesso.\n\nUse /boletim para ver notas ou /boletim_pdf para gerar o PDF.`,
      { parse_mode: 'HTML' }
    );
  } catch (error) {
    const status = error.response ? error.response.status : null;
    const msg = status === 401 ? 'Matrícula ou senha incorretos.' : 'Falha na comunicação com o SUAP.';
    await ctx.telegram.editMessageText(ctx.chat.id, waitMsg.message_id, null, `❌ ${msg}`);
  }
});

// Boletim em Texto no Chat
bot.command('boletim', async (ctx) => {
  const user = getUsuario(ctx.chat.id);
  if (!user || !user.token_jwt) {
    return ctx.reply('⚠️ Faça login antes com `/login <matricula> <senha>`', { parse_mode: 'Markdown' });
  }

  const waitMsg = await ctx.reply('📊 Carregando boletim...');

  try {
    const [perfil, boletim] = await Promise.all([
      getPerfilAluno(ctx.chat.id),
      obterBoletim(ctx.chat.id, ctx.message.text)
    ]);
    if (!boletim) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        waitMsg.message_id,
        null,
        '⚠️ Use: /boletim ou /boletim <ano> <periodo> (ex: /boletim 2026 1)'
      );
    }
    const { ano, periodo, disciplinas } = boletim;

    if (disciplinas.length === 0) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        waitMsg.message_id,
        null,
        `❌ Nenhuma disciplina encontrada para ${ano}/${periodo}.`
      );
    }

    // HTML em vez de Markdown: nomes com _ * [ ` não quebram a mensagem
    const h = escaparHtml;
    let totalFaltas = 0;
    let resposta = `📊 <b>Boletim SUAP — ${ano}/${periodo}</b>\n`;
    resposta += `👤 <b>Aluno(a):</b> ${h(perfil.nome)}\n`;
    resposta += `🆔 <b>Matrícula:</b> <code>${h(perfil.matricula)}</code>`;

    disciplinas.forEach((mat) => {
      totalFaltas += mat.faltas || 0;
      let bloco = `📚 <b>${h(mat.nome)}</b>\n`;
      bloco += `• <b>Situação:</b> <code>${h(mat.situacao)}</code> | <b>Faltas:</b> <code>${mat.faltas ?? '—'}</code>`;
      bloco += ` | <b>Frequência:</b> <code>${h(formatarPercentual(mat.frequencia))}</code>\n`;

      const notas = mat.notas.map((n) => `<b>${h(n.rotulo)}:</b> <code>${h(formatarNota(n.nota))}</code>`);
      notas.push(`<b>Média:</b> <code>${h(formatarNota(mat.media))}</code>`);
      bloco += `• ${notas.join(' | ')}`;
      resposta += `\n\n${bloco}`;
    });

    resposta += `\n\n📈 <b>Total de Faltas no Semestre:</b> <code>${totalFaltas} faltas</code>`;

    const partes = dividirMensagem(resposta);
    const botaoPdf = Markup.inlineKeyboard([
      [Markup.button.callback(`📄 Baixar PDF (${ano}/${periodo})`, `pdf_${ano}_${periodo}`)]
    ]);

    for (let i = 0; i < partes.length; i++) {
      const ultima = i === partes.length - 1;
      const opcoes = { parse_mode: 'HTML', ...(ultima ? botaoPdf : {}) };
      if (i === 0) {
        await ctx.telegram.editMessageText(ctx.chat.id, waitMsg.message_id, null, partes[i], opcoes);
      } else {
        await ctx.reply(partes[i], opcoes);
      }
    }

  } catch (error) {
    registrarErro('ERRO BOLETIM', error);
    ctx.telegram.editMessageText(
      ctx.chat.id,
      waitMsg.message_id,
      null,
      mensagemDeErro(error, 'consultar o boletim')
    ).catch(() => ctx.reply(mensagemDeErro(error, 'consultar o boletim')));
  }
});

// Ação do Botão Inline
bot.action(/pdf_(\d+)_(\d+)/, async (ctx) => {
  await ctx.answerCbQuery('Gerando PDF semântico...');
  const ano = ctx.match[1];
  const periodo = ctx.match[2];
  return enviarBoletimPdf(ctx, `/boletim_pdf ${ano} ${periodo}`);
});

// Comando /boletim_pdf
bot.command('boletim_pdf', async (ctx) => {
  const user = getUsuario(ctx.chat.id);
  if (!user || !user.token_jwt) {
    return ctx.reply('⚠️ Faça login antes com `/login <matricula> <senha>`', { parse_mode: 'Markdown' });
  }

  return enviarBoletimPdf(ctx, ctx.message.text);
});

// Envio do PDF Semântico
// texto: "/boletim_pdf" ou "/boletim_pdf <ano> <periodo>"
async function enviarBoletimPdf(ctx, texto) {
  const user = getUsuario(ctx.chat.id);
  if (!user || !user.token_jwt) {
    return ctx.reply('⚠️ Faça login antes com `/login <matricula> <senha>`', { parse_mode: 'Markdown' });
  }

  const waitMsg = await ctx.reply('📄 Gerando boletim em PDF...');

  try {
    const [perfil, boletim] = await Promise.all([
      getPerfilAluno(ctx.chat.id),
      obterBoletim(ctx.chat.id, texto)
    ]);
    if (!boletim) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        waitMsg.message_id,
        null,
        '⚠️ Use: /boletim_pdf ou /boletim_pdf <ano> <periodo> (ex: /boletim_pdf 2026 1)'
      );
    }
    const { ano, periodo, disciplinas } = boletim;

    if (disciplinas.length === 0) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        waitMsg.message_id,
        null,
        `❌ Nenhuma disciplina encontrada para gerar o PDF de ${ano}/${periodo}.`
      );
    }

    const totalFaltas = disciplinas.reduce((acc, d) => acc + (d.faltas || 0), 0);

    const pdfBuffer = await gerarPdfTabelaSemantica({
      aluno: perfil.nome,
      matricula: perfil.matricula,
      campus: perfil.campus,
      ano,
      periodo,
      disciplinas,
      totalFaltas
    });

    const nomeSanitizado = perfil.nome
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/\s+/g, '_')
      .replace(/[^a-zA-Z0-9_]/g, '');
    const filename = `Boletim_${ano}_${periodo}_${nomeSanitizado}.pdf`;

    await ctx.replyWithDocument(
      {
        source: pdfBuffer,
        filename: filename
      },
      {
        caption: `📄 <b>Boletim Acadêmico — ${ano}/${periodo}</b>\nAluno(a): <b>${escaparHtml(perfil.nome)}</b>`,
        parse_mode: 'HTML'
      }
    );

    await ctx.deleteMessage(waitMsg.message_id);

  } catch (error) {
    registrarErro('ERRO PDF', error);
    ctx.telegram.editMessageText(
      ctx.chat.id,
      waitMsg.message_id,
      null,
      mensagemDeErro(error, 'gerar o PDF')
    );
  }
}

// Sincronização
bot.command('sincronizar', async (ctx) => {
  const user = getUsuario(ctx.chat.id);
  if (!user || !user.token_jwt) {
    return ctx.reply('⚠️ Faça login antes usando `/login <matricula> <senha>`.', { parse_mode: 'Markdown' });
  }

  const waitMsg = await ctx.reply('🔄 Consultando avaliações no SUAP...');

  try {
    const avaliacoes = await suapGetTodos(ctx.chat.id, '/api/ensino/minhas-proximas-avaliacoes/');

    if (!avaliacoes || avaliacoes.length === 0) {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        waitMsg.message_id,
        null,
        '🎉 Nenhuma avaliação futura cadastrada no momento pelo corpo docente.'
      );
    }

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO avaliacoes (chat_id, suap_id, sigla, descricao, diario, data_avaliacao, hora_lembrete)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    let inseridas = 0;
    for (const item of avaliacoes) {
      if (item.data) {
        const result = insertStmt.run(
          ctx.chat.id.toString(),
          item.id || null,
          item.sigla || 'Avaliação',
          item.descricao || '',
          item.diario || 'Disciplina',
          item.data,
          user.hora_padrao_lembrete
        );
        if (result.changes > 0) inseridas++;
      }
    }

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      waitMsg.message_id,
      null,
      `✅ *Sincronização concluída!*\n• Novas avaliações: \`${inseridas}\`\n• Horário de aviso: \`${user.hora_padrao_lembrete}\``,
      { parse_mode: 'Markdown' }
    );
  } catch (error) {
    registrarErro('ERRO SINCRONIZAR', error);
    ctx.telegram.editMessageText(ctx.chat.id, waitMsg.message_id, null, mensagemDeErro(error, 'sincronizar com o SUAP'));
  }
});

// Cadastro Manual de Prova
bot.command('add', (ctx) => {
  const input = ctx.message.text.replace('/add', '').trim();
  const [materia, dataBr, horaLembrete] = input.split('|').map((p) => p.trim());

  if (!materia || !dataBr || !horaLembrete) {
    return ctx.reply(
      '⚠️ Use: `/add Nome da Matéria | DD/MM/AAAA | HH:MM`\nExemplo:\n`/add Banco de Dados | 25/11/2026 | 07:30`',
      { parse_mode: 'Markdown' }
    );
  }

  const [dia, mes, ano] = dataBr.split('/');
  if (!dia || !mes || !ano) return ctx.reply('⚠️ Formato de data inválido. Use DD/MM/AAAA.');
  const dataFormatada = `${ano}-${mes.padStart(2, '0')}-${dia.padStart(2, '0')}`;

  if (!/^\d{2}:\d{2}$/.test(horaLembrete)) {
    return ctx.reply('⚠️ Formato de hora inválido. Use HH:MM.');
  }

  db.prepare(`
    INSERT INTO avaliacoes (chat_id, suap_id, sigla, descricao, diario, data_avaliacao, hora_lembrete)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(ctx.chat.id.toString(), null, 'Manual', materia, materia, dataFormatada, horaLembrete);

  ctx.reply(
    `✅ *Prova cadastrada!*\n📖 *Disciplina:* ${materia}\n📅 *Data:* ${dataBr}\n⏰ *Lembrete:* ${horaLembrete}`,
    { parse_mode: 'Markdown' }
  );
});

// Alteração de Horário
bot.command('horario', (ctx) => {
  const args = ctx.message.text.split(' ');
  const novaHora = args[1];

  if (!novaHora || !/^\d{2}:\d{2}$/.test(novaHora)) {
    return ctx.reply('⚠️ Formato inválido! Use: `/horario HH:MM` (ex: `/horario 07:00`)', { parse_mode: 'Markdown' });
  }

  db.prepare('UPDATE usuarios SET hora_padrao_lembrete = ? WHERE chat_id = ?').run(novaHora, ctx.chat.id.toString());
  db.prepare('UPDATE avaliacoes SET hora_lembrete = ? WHERE chat_id = ? AND notificado = 0').run(novaHora, ctx.chat.id.toString());

  ctx.reply(`⏰ Horário padrão atualizado para *${novaHora}*!`, { parse_mode: 'Markdown' });
});

// Listagem de Provas
bot.command('provas', (ctx) => {
  const provas = db.prepare(`
    SELECT * FROM avaliacoes 
    WHERE chat_id = ? AND notificado = 0 
    ORDER BY data_avaliacao ASC
  `).all(ctx.chat.id.toString());

  if (provas.length === 0) {
    return ctx.reply('🎉 Nenhuma prova pendente.');
  }

  let msg = '📋 *Próximas Avaliações Salvas:*\n\n';
  provas.forEach((p) => {
    const [ano, mes, dia] = p.data_avaliacao.split('-');
    msg += `• *${p.sigla}* — ${p.diario}\n`;
    if (p.descricao) msg += `  📝 _${p.descricao}_\n`;
    msg += `  📅 Data: \`${dia}/${mes}/${ano}\` | ⏰ Lembrete: \`${p.hora_lembrete}\`\n\n`;
  });

  ctx.reply(msg, { parse_mode: 'Markdown' });
});

// Logout
bot.command('logout', (ctx) => {
  db.prepare('DELETE FROM usuarios WHERE chat_id = ?').run(ctx.chat.id.toString());
  ctx.reply('🚪 Você foi desconectado e seu token foi removido.');
});

// ==========================================
// 4. Cron Job: Notificações a cada Minuto
// ==========================================
cron.schedule('* * * * *', () => {
  const agora = new Date();
  const ano = agora.getFullYear();
  const mes = String(agora.getMonth() + 1).padStart(2, '0');
  const dia = String(agora.getDate()).padStart(2, '0');
  const hora = String(agora.getHours()).padStart(2, '0');
  const minuto = String(agora.getMinutes()).padStart(2, '0');

  const hoje = `${ano}-${mes}-${dia}`;
  const horaAtual = `${hora}:${minuto}`;

  const lista = db.prepare(`
    SELECT * FROM avaliacoes 
    WHERE data_avaliacao = ? AND hora_lembrete = ? AND notificado = 0
  `).all(hoje, horaAtual);

  for (const item of lista) {
    bot.telegram.sendMessage(
      item.chat_id,
      `🚨 *LEMBRETE DE AVALIAÇÃO HOJE!*\n\n` +
      `📖 *Disciplina:* ${escaparMarkdown(item.diario)}\n` +
      `📌 *Avaliação:* ${escaparMarkdown(item.sigla)} ${item.descricao ? `(${escaparMarkdown(item.descricao)})` : ''}\n` +
      `📅 *Data:* Hoje (${dia}/${mes}/${ano})\n\n` +
      `Revise o conteúdo e boa sorte! 🚀`,
      { parse_mode: 'Markdown' }
    ).then(() => {
      db.prepare('UPDATE avaliacoes SET notificado = 1 WHERE id = ?').run(item.id);
    }).catch(err => console.error('Erro no envio da notificação:', err.message));
  }
}, { timezone: FUSO_HORARIO });

// ==========================================
// 5. Inicialização do Bot
// ==========================================
bot.launch();
console.log('🤖 Bot SUAP Notifier ativo e monitorando!');

process.once('SIGINT', () => { db.close(); bot.stop('SIGINT'); });
process.once('SIGTERM', () => { db.close(); bot.stop('SIGTERM'); });