/**
 * ============================================================================
 * CBMS - Google Sheets Headless CMS Synchronization Engine (Model B)
 * ============================================================================
 * Script para vincular Google Sheets con el repositorio GitHub Pages del CBMS.
 * Permite configurar la conexion, inicializar las pestanas y publicar novedades
 * y agenda de actividades con un solo clic desde el menu de Google Sheets.
 *
 * Modelo de Seguridad en 5 Capas:
 * 1. Acceso a Google Drive restringido a las cuentas autorizadas del centro.
 * 2. Moderacion por columna de estado (Borrador, Publicado, Archivado).
 * 3. Lista blanca de correos autorizados para disparar la sincronizacion.
 * 4. Aislamiento del GitHub PAT en ScriptProperties (nunca visible en celdas).
 * 5. Token Fine-Grained de minimo privilegio acotado a este repositorio.
 */

const DEFAULT_GITHUB_OWNER = 'cbms-unq';
const DEFAULT_GITHUB_REPO = 'cbms-unq.github.io';
const DEFAULT_GITHUB_BRANCH = 'main';

const SHEET_SCHEMAS = {
  Novedades: {
    headers: [
      'id',
      'tipo',
      'titulo_es',
      'titulo_en',
      'fecha',
      'fecha_expiracion',
      'resumen_es',
      'resumen_en',
      'enlace_url',
      'estado'
    ],
    tipos: ['Noticia', 'Llamado / Beca', 'Seminario', 'Publicación'],
    dateCols: [5, 6],
    widths: [55, 130, 240, 220, 105, 120, 300, 260, 200, 105],
    remotePath: 'data/novedades.json'
  },
  Actividades: {
    headers: [
      'id',
      'tipo',
      'titulo_es',
      'titulo_en',
      'fecha',
      'horario_lugar',
      'resumen_es',
      'resumen_en',
      'enlace_url',
      'estado'
    ],
    tipos: ['Seminario', 'Taller', 'Jornada', 'Defensa de Tesis'],
    dateCols: [5],
    widths: [55, 135, 240, 220, 105, 210, 300, 260, 200, 105],
    remotePath: 'data/actividades.json'
  }
};

const VALID_STATES = ['Borrador', 'Publicado', 'Archivado'];

/**
 * Hook de inicio: agrega el menu personalizado al abrir la hoja de calculo.
 */
function onOpen() {
  const ui = SpreadsheetApp.getUi();
  ui.createMenu('CBMS - Gestión Web')
    .addItem('Publicar Novedades', 'publicarNovedades')
    .addItem('Publicar Agenda de Actividades', 'publicarActividades')
    .addItem('Sincronizar Todo (Novedades y Agenda)', 'sincronizarTodo')
    .addSeparator()
    .addItem('Configurar Conexión (GitHub y Correos)', 'configurarConexion')
    .addItem('Inicializar Planilla (Crear Pestañas)', 'inicializarPlanilla')
    .addToUi();
}

/**
 * Obtiene la configuracion segura desde ScriptProperties.
 */
function getConfig() {
  const props = PropertiesService.getScriptProperties();
  const token = (props.getProperty('GITHUB_PAT') || '').trim();
  const owner = (props.getProperty('GITHUB_OWNER') || DEFAULT_GITHUB_OWNER).trim();
  const repo = (props.getProperty('GITHUB_REPO') || DEFAULT_GITHUB_REPO).trim();
  const branch = (props.getProperty('GITHUB_BRANCH') || DEFAULT_GITHUB_BRANCH).trim();

  if (!token) {
    throw new Error(
      'Falta configurar GITHUB_PAT. Use el menú "CBMS - Gestión Web > Configurar Conexión".'
    );
  }

  return { token, owner, repo, branch };
}

/**
 * Valida si el usuario activo pertenece a la lista blanca de publicadores.
 */
function validarUsuarioAutorizado() {
  const emailUsuario = Session.getActiveUser().getEmail().toLowerCase();
  const props = PropertiesService.getScriptProperties();
  const whitelistRaw = props.getProperty('WHITELIST_EMAILS') || '';
  const whitelist = whitelistRaw
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => e.length > 0);

  if (whitelist.length > 0 && !whitelist.includes(emailUsuario)) {
    throw new Error(
      `El usuario ${emailUsuario} no tiene permisos para operar en la web oficial del CBMS.`
    );
  }
  return emailUsuario;
}

/**
 * Asistente guiado para guardar token de GitHub, repositorio y correos autorizados.
 */
function configurarConexion() {
  const ui = SpreadsheetApp.getUi();

  try {
    const props = PropertiesService.getScriptProperties();
    const existingWhitelist = (props.getProperty('WHITELIST_EMAILS') || '').trim();
    if (existingWhitelist) {
      validarUsuarioAutorizado();
    }

    const activeEmail = Session.getActiveUser().getEmail().toLowerCase();
    const hasToken = Boolean((props.getProperty('GITHUB_PAT') || '').trim());
    const currentOwner = props.getProperty('GITHUB_OWNER') || DEFAULT_GITHUB_OWNER;
    const currentRepo = props.getProperty('GITHUB_REPO') || DEFAULT_GITHUB_REPO;
    const currentBranch = props.getProperty('GITHUB_BRANCH') || DEFAULT_GITHUB_BRANCH;

    // 1. Token de GitHub (GITHUB_PAT)
    const tokenHint = hasToken
      ? 'Ya existe un token guardado. Pegue uno nuevo para reemplazarlo o deje vacío para mantener el actual:'
      : 'Pegue el Token Fine-Grained de GitHub (empieza con github_pat_...):';
    const tokenRes = ui.prompt(
      'Paso 1 de 3 - Token de GitHub (GITHUB_PAT)',
      tokenHint,
      ui.ButtonSet.OK_CANCEL
    );
    if (tokenRes.getSelectedButton() !== ui.Button.OK) return;

    const newToken = tokenRes.getResponseText().trim();
    if (!newToken && !hasToken) {
      ui.alert('Configuración cancelada', 'Debe ingresar un token de GitHub para continuar.', ui.ButtonSet.OK);
      return;
    }

    // 2. Correos autorizados (WHITELIST_EMAILS)
    const suggestedEmails = existingWhitelist || activeEmail;
    const emailRes = ui.prompt(
      'Paso 2 de 3 - Correos autorizados (WHITELIST_EMAILS)',
      'Ingrese los correos autorizados a publicar, separados por coma.\n' +
        `Valor sugerido/actual: ${suggestedEmails}\n` +
        '(Deje vacío para usar ese valor):',
      ui.ButtonSet.OK_CANCEL
    );
    if (emailRes.getSelectedButton() !== ui.Button.OK) return;

    const rawEmails = emailRes.getResponseText().trim();
    const finalEmails = rawEmails || suggestedEmails;

    // 3. Repositorio destino (owner/repo:branch)
    const defaultRepoSpec = `${currentOwner}/${currentRepo}:${currentBranch}`;
    const repoRes = ui.prompt(
      'Paso 3 de 3 - Repositorio de GitHub',
      'Formato: usuario/repositorio:rama\n' +
        `Valor actual: ${defaultRepoSpec}\n` +
        '(Deje vacío para mantener el valor actual):',
      ui.ButtonSet.OK_CANCEL
    );
    if (repoRes.getSelectedButton() !== ui.Button.OK) return;

    let finalOwner = currentOwner;
    let finalRepo = currentRepo;
    let finalBranch = currentBranch;
    const repoInput = repoRes.getResponseText().trim();

    if (repoInput) {
      const [ownerRepoPart, branchPart] = repoInput.split(':');
      const parts = ownerRepoPart.split('/');
      if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
        ui.alert(
          'Formato inválido',
          'Use el formato usuario/repositorio:rama (ejemplo: cbms-unq/cbms-unq.github.io:main).',
          ui.ButtonSet.OK
        );
        return;
      }
      finalOwner = parts[0].trim();
      finalRepo = parts[1].trim();
      finalBranch = (branchPart || DEFAULT_GITHUB_BRANCH).trim();
    }

    const toSave = {
      GITHUB_OWNER: finalOwner,
      GITHUB_REPO: finalRepo,
      GITHUB_BRANCH: finalBranch,
      WHITELIST_EMAILS: finalEmails
    };
    if (newToken) {
      toSave.GITHUB_PAT = newToken;
    }

    props.setProperties(toSave, false);

    ui.alert(
      'Conexión configurada',
      'Los datos se guardaron de forma segura.\n\n' +
        `Repositorio: ${finalOwner}/${finalRepo} (rama ${finalBranch})\n` +
        `Correos autorizados: ${finalEmails || '(sin restricción)'}\n` +
        `Token: ${newToken ? 'Actualizado' : 'Se mantuvo el anterior'}`,
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert('Error en la configuración', err.message, ui.ButtonSet.OK);
  }
}

/**
 * Crea y formatea automaticamente las pestanas Novedades y Actividades.
 * Es segura: no borra ni sobreescribe datos existentes.
 */
function inicializarPlanilla() {
  const ui = SpreadsheetApp.getUi();

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const summary = [];

    Object.keys(SHEET_SCHEMAS).forEach(sheetName => {
      const schema = SHEET_SCHEMAS[sheetName];
      let sheet = ss.getSheetByName(sheetName);
      let created = false;

      if (!sheet) {
        sheet = ss.insertSheet(sheetName);
        created = true;
      }

      const isEmpty = sheet.getLastRow() === 0;
      if (isEmpty) {
        sheet.getRange(1, 1, 1, schema.headers.length).setValues([schema.headers]);
      }

      aplicarFormatoPestana(sheet, schema);

      let importedCount = 0;
      if (sheet.getLastRow() === 1) {
        importedCount = importarDatosDesdeGitHubSiDisponible(sheet, sheetName, schema);
      }

      if (created) {
        summary.push(
          `${sheetName}: creada y formateada` +
          (importedCount > 0 ? ` (${importedCount} registro(s) importado(s) desde la web)` : '')
        );
      } else if (isEmpty) {
        summary.push(
          `${sheetName}: encabezados y formato aplicados` +
          (importedCount > 0 ? ` (${importedCount} registro(s) importado(s) desde la web)` : '')
        );
      } else {
        summary.push(`${sheetName}: ya existía con datos (se conservaron intactos y se actualizó el formato)`);
      }
    });

    // Eliminar hoja inicial vacia por defecto (Hoja 1 / Sheet1) si quedo sin usar
    ['Hoja 1', 'Sheet1'].forEach(defaultName => {
      const defaultSheet = ss.getSheetByName(defaultName);
      if (defaultSheet && defaultSheet.getLastRow() === 0 && ss.getSheets().length > 2) {
        ss.deleteSheet(defaultSheet);
      }
    });

    ui.alert(
      'Planilla inicializada',
      `Resumen de la operación:\n\n- ${summary.join('\n- ')}`,
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert('Error al inicializar la planilla', err.message, ui.ButtonSet.OK);
  }
}

/**
 * Aplica encabezados visuales, anchos, desplegables y formato de fechas y estados.
 */
function aplicarFormatoPestana(sheet, schema) {
  const numCols = schema.headers.length;
  const maxDataRows = 200;

  sheet.setFrozenRows(1);

  const headerRange = sheet.getRange(1, 1, 1, numCols);
  headerRange
    .setBackground('#2d4c28')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setHorizontalAlignment('left')
    .setVerticalAlignment('middle');
  sheet.setRowHeight(1, 28);

  schema.widths.forEach((width, idx) => {
    sheet.setColumnWidth(idx + 1, width);
  });

  // Desplegable para columna tipo (columna B = 2)
  const tipoRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(schema.tipos, true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, 2, maxDataRows, 1).setDataValidation(tipoRule);

  // Desplegable para columna estado (columna J = 10)
  const estadoRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(VALID_STATES, true)
    .setAllowInvalid(false)
    .build();
  const estadoRange = sheet.getRange(2, numCols, maxDataRows, 1);
  estadoRange.setDataValidation(estadoRule);

  // Formato ISO YYYY-MM-DD en columnas de fecha
  schema.dateCols.forEach(col => {
    sheet.getRange(2, col, maxDataRows, 1).setNumberFormat('yyyy-mm-dd');
  });

  // Ajuste de texto en resumenes (columnas G y H)
  sheet.getRange(2, 7, maxDataRows, 2).setWrap(true);

  // Formato condicional para estados
  const rules = [
    SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo('Publicado')
      .setBackground('#dcfce7')
      .setFontColor('#166534')
      .setRanges([estadoRange])
      .build(),
    SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo('Borrador')
      .setBackground('#fef3c7')
      .setFontColor('#92400e')
      .setRanges([estadoRange])
      .build(),
    SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo('Archivado')
      .setBackground('#e5e7eb')
      .setFontColor('#374151')
      .setRanges([estadoRange])
      .build()
  ];
  sheet.setConditionalFormatRules(rules);
}

/**
 * Si GITHUB_PAT ya esta configurado, importa los registros actuales publicados
 * en el repositorio para que la planilla no arranque vacia.
 */
function importarDatosDesdeGitHubSiDisponible(sheet, sheetName, schema) {
  try {
    const props = PropertiesService.getScriptProperties();
    if (!(props.getProperty('GITHUB_PAT') || '').trim()) {
      return 0;
    }

    const remote = getGitHubFile(schema.remotePath);
    if (!remote.exists || !remote.content) {
      return 0;
    }

    const items = JSON.parse(remote.content);
    if (!Array.isArray(items) || items.length === 0) {
      return 0;
    }

    const rows = items.map((item, idx) => {
      if (sheetName === 'Novedades') {
        return [
          item.id || idx + 1,
          item.tipo || 'Noticia',
          item.titulo_es || '',
          item.titulo_en || '',
          item.fecha || '',
          item.fecha_expiracion || '',
          item.resumen_es || '',
          item.resumen_en || '',
          item.enlace_url || '',
          'Publicado'
        ];
      }
      return [
        item.id || idx + 1,
        item.tipo || 'Seminario',
        item.titulo_es || '',
        item.titulo_en || '',
        item.fecha || '',
        item.horario_lugar || '',
        item.resumen_es || '',
        item.resumen_en || '',
        item.enlace_url || '',
        'Publicado'
      ];
    });

    sheet.getRange(2, 1, rows.length, schema.headers.length).setValues(rows);
    return rows.length;
  } catch (e) {
    return 0;
  }
}

/**
 * Ejecuta una peticion autenticada contra la API REST de GitHub.
 */
function githubApiRequest(url, method, payloadObj) {
  const cfg = getConfig();
  const options = {
    method: method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'CBMS-Sheets-CMS/1.1'
    },
    muteHttpExceptions: true
  };

  if (payloadObj !== undefined) {
    options.contentType = 'application/json; charset=utf-8';
    options.payload = JSON.stringify(payloadObj);
  }

  return UrlFetchApp.fetch(url, options);
}

/**
 * Consulta el archivo en GitHub (GET) para obtener SHA y contenido actual.
 */
function getGitHubFile(filePath) {
  const cfg = getConfig();
  const url = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${filePath}?ref=${cfg.branch}`;
  const response = githubApiRequest(url, 'get');
  const status = response.getResponseCode();

  if (status === 200) {
    const data = JSON.parse(response.getContentText());
    let decodedContent = null;
    if (data.content) {
      const rawBytes = Utilities.base64Decode(data.content.replace(/\n/g, ''));
      decodedContent = Utilities.newBlob(rawBytes).getDataAsString('UTF-8');
    }
    return {
      exists: true,
      sha: data.sha,
      content: decodedContent
    };
  } else if (status === 404) {
    return { exists: false, sha: null, content: null };
  } else {
    throw new Error(`Error al consultar GitHub (${status}): ${response.getContentText()}`);
  }
}

/**
 * Verifica si el nuevo JSON difiere del archivo actualmente publicado en GitHub.
 */
function hasRemoteContentChanged(remote, newJsonStr) {
  if (!remote || !remote.exists || remote.content === null) {
    return true;
  }
  const normalizedRemote = String(remote.content).replace(/\r\n/g, '\n').trim();
  const normalizedNew = String(newJsonStr).replace(/\r\n/g, '\n').trim();
  return normalizedRemote !== normalizedNew;
}

/**
 * Commitea y actualiza un archivo individual en GitHub via Contents REST API (PUT).
 */
function commitGitHubFile(filePath, jsonContent, commitMessage, currentSha) {
  const cfg = getConfig();
  const url = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${filePath}`;

  // Codificacion segura Base64 con soporte pleno UTF-8 (tildes, enes, dieresis)
  const base64Content = Utilities.base64Encode(jsonContent, Utilities.Charset.UTF_8);

  const payload = {
    message: commitMessage,
    content: base64Content,
    branch: cfg.branch
  };

  if (currentSha) {
    payload.sha = currentSha;
  }

  const response = githubApiRequest(url, 'put', payload);
  const status = response.getResponseCode();

  if (status === 200 || status === 201) {
    return JSON.parse(response.getContentText());
  } else {
    throw new Error(`Fallo al commitear en GitHub (${status}): ${response.getContentText()}`);
  }
}

/**
 * Commitea multiples archivos en un unico commit atomico usando Git Data API.
 * Evita que dos despliegues consecutivos de GitHub Pages se cancelen entre si.
 */
function commitMultipleGitHubFiles(files, commitMessage) {
  const cfg = getConfig();
  const repoBase = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}`;

  // 1. Obtener el SHA del ultimo commit de la rama
  const refResp = githubApiRequest(`${repoBase}/git/ref/heads/${cfg.branch}`, 'get');
  if (refResp.getResponseCode() !== 200) {
    throw new Error(`No se pudo leer la rama ${cfg.branch}: ${refResp.getContentText()}`);
  }
  const latestCommitSha = JSON.parse(refResp.getContentText()).object.sha;

  // 2. Obtener el arbol base del ultimo commit
  const commitResp = githubApiRequest(`${repoBase}/git/commits/${latestCommitSha}`, 'get');
  if (commitResp.getResponseCode() !== 200) {
    throw new Error(`No se pudo leer el commit base: ${commitResp.getContentText()}`);
  }
  const baseTreeSha = JSON.parse(commitResp.getContentText()).tree.sha;

  // 3. Crear blobs codificados en Base64 UTF-8 para cada archivo modificado
  const treeEntries = files.map(file => {
    const blobResp = githubApiRequest(`${repoBase}/git/blobs`, 'post', {
      content: Utilities.base64Encode(file.jsonContent, Utilities.Charset.UTF_8),
      encoding: 'base64'
    });
    if (blobResp.getResponseCode() !== 201) {
      throw new Error(`Error al preparar ${file.path}: ${blobResp.getContentText()}`);
    }
    const blobSha = JSON.parse(blobResp.getContentText()).sha;
    return {
      path: file.path,
      mode: '100644',
      type: 'blob',
      sha: blobSha
    };
  });

  // 4. Crear nuevo arbol Git
  const treeResp = githubApiRequest(`${repoBase}/git/trees`, 'post', {
    base_tree: baseTreeSha,
    tree: treeEntries
  });
  if (treeResp.getResponseCode() !== 201) {
    throw new Error(`Error al crear el árbol Git: ${treeResp.getContentText()}`);
  }
  const newTreeSha = JSON.parse(treeResp.getContentText()).sha;

  // 5. Crear el commit unificado
  const newCommitResp = githubApiRequest(`${repoBase}/git/commits`, 'post', {
    message: commitMessage,
    tree: newTreeSha,
    parents: [latestCommitSha]
  });
  if (newCommitResp.getResponseCode() !== 201) {
    throw new Error(`Error al crear el commit unificado: ${newCommitResp.getContentText()}`);
  }
  const newCommitData = JSON.parse(newCommitResp.getContentText());

  // 6. Actualizar la referencia de la rama
  const updateRefResp = githubApiRequest(`${repoBase}/git/refs/heads/${cfg.branch}`, 'patch', {
    sha: newCommitData.sha
  });
  if (updateRefResp.getResponseCode() !== 200) {
    throw new Error(`Error al actualizar la rama ${cfg.branch}: ${updateRefResp.getContentText()}`);
  }

  return newCommitData;
}

/**
 * Parsea y formatea un valor a fecha ISO YYYY-MM-DD (o null si la celda esta vacia).
 */
function formatISODate(val) {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  const str = String(val).trim();
  if (!str) return null;

  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  const dmyMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    return `${dmyMatch[3]}-${month}-${day}`;
  }

  return null;
}

/**
 * Construye la lista filtrada y ordenada de Novedades en estado Publicado.
 */
function construirNovedadesActivas() {
  SpreadsheetApp.flush();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Novedades');
  if (!sheet) {
    throw new Error('No se encontró la pestaña "Novedades". Ejecute primero "Inicializar Planilla".');
  }

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) {
    return [];
  }

  const headers = data[0].map(h => String(h).trim().toLowerCase());
  const colIdx = {
    id: headers.indexOf('id'),
    tipo: headers.indexOf('tipo'),
    titulo_es: headers.indexOf('titulo_es'),
    titulo_en: headers.indexOf('titulo_en'),
    fecha: headers.indexOf('fecha'),
    fecha_expiracion: headers.indexOf('fecha_expiracion'),
    resumen_es: headers.indexOf('resumen_es'),
    resumen_en: headers.indexOf('resumen_en'),
    enlace_url: headers.indexOf('enlace_url'),
    estado: headers.indexOf('estado')
  };

  const todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const activeItems = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const estado = String(row[colIdx.estado] || '').trim().toLowerCase();
    if (estado !== 'publicado') continue;

    const tituloEs = String(row[colIdx.titulo_es] || '').trim();
    const resumenEs = String(row[colIdx.resumen_es] || '').trim();
    if (!tituloEs && !resumenEs) continue;

    const fechaPub = formatISODate(row[colIdx.fecha]);
    const fechaExp = formatISODate(row[colIdx.fecha_expiracion]);

    // Depuracion automatica de convocatorias expiradas
    if (fechaExp && fechaExp < todayStr) {
      continue;
    }

    activeItems.push({
      id: Number(row[colIdx.id]) || i,
      tipo: String(row[colIdx.tipo] || 'Noticia').trim(),
      titulo_es: tituloEs,
      titulo_en: String(row[colIdx.titulo_en] || tituloEs).trim(),
      fecha: fechaPub,
      fecha_expiracion: fechaExp,
      resumen_es: resumenEs,
      resumen_en: String(row[colIdx.resumen_en] || resumenEs).trim(),
      enlace_url: row[colIdx.enlace_url] ? String(row[colIdx.enlace_url]).trim() : null
    });
  }

  // Ordenar cronologicamente descendente (con fecha primero; sin fecha al final)
  activeItems.sort((a, b) => {
    if (a.fecha && b.fecha) return b.fecha.localeCompare(a.fecha);
    if (a.fecha) return -1;
    if (b.fecha) return 1;
    return 0;
  });

  return activeItems;
}

/**
 * Construye la lista filtrada y ordenada de Actividades en estado Publicado.
 */
function construirActividadesActivas() {
  SpreadsheetApp.flush();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Actividades');
  if (!sheet) {
    throw new Error('No se encontró la pestaña "Actividades". Ejecute primero "Inicializar Planilla".');
  }

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) {
    return [];
  }

  const headers = data[0].map(h => String(h).trim().toLowerCase());
  const colIdx = {
    id: headers.indexOf('id'),
    tipo: headers.indexOf('tipo'),
    titulo_es: headers.indexOf('titulo_es'),
    titulo_en: headers.indexOf('titulo_en'),
    fecha: headers.indexOf('fecha'),
    horario_lugar: headers.indexOf('horario_lugar'),
    resumen_es: headers.indexOf('resumen_es'),
    resumen_en: headers.indexOf('resumen_en'),
    enlace_url: headers.indexOf('enlace_url'),
    estado: headers.indexOf('estado')
  };

  const activeItems = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    const estado = String(row[colIdx.estado] || '').trim().toLowerCase();
    if (estado !== 'publicado') continue;

    const tituloEs = String(row[colIdx.titulo_es] || '').trim();
    const resumenEs = String(row[colIdx.resumen_es] || '').trim();
    if (!tituloEs && !resumenEs) continue;

    const fechaEvt = formatISODate(row[colIdx.fecha]);

    activeItems.push({
      id: Number(row[colIdx.id]) || i,
      tipo: String(row[colIdx.tipo] || 'Seminario').trim(),
      titulo_es: tituloEs,
      titulo_en: String(row[colIdx.titulo_en] || tituloEs).trim(),
      fecha: fechaEvt,
      horario_lugar: String(row[colIdx.horario_lugar] || '').trim(),
      resumen_es: resumenEs,
      resumen_en: String(row[colIdx.resumen_en] || resumenEs).trim(),
      enlace_url: row[colIdx.enlace_url] ? String(row[colIdx.enlace_url]).trim() : null
    });
  }

  // Ordenar cronologicamente ascendente (eventos con fecha primero; ciclos sin fecha al final)
  activeItems.sort((a, b) => {
    if (a.fecha && b.fecha) return a.fecha.localeCompare(b.fecha);
    if (a.fecha) return -1;
    if (b.fecha) return 1;
    return 0;
  });

  return activeItems;
}

/**
 * Publica la pestana de Novedades hacia data/novedades.json.
 */
function publicarNovedades() {
  const ui = SpreadsheetApp.getUi();

  try {
    const editorEmail = validarUsuarioAutorizado();
    const activeItems = construirNovedadesActivas();
    const jsonStr = JSON.stringify(activeItems, null, 2);
    const remote = getGitHubFile('data/novedades.json');

    if (!hasRemoteContentChanged(remote, jsonStr)) {
      ui.alert(
        'Sin cambios pendientes',
        `Las ${activeItems.length} novedades publicadas ya coinciden con lo que está en la web.`,
        ui.ButtonSet.OK
      );
      return;
    }

    const msg = 'content: update news and calls via content manager';
    const res = commitGitHubFile('data/novedades.json', jsonStr, msg, remote.sha);
    const shortSha = res.commit ? res.commit.sha.substring(0, 7) : 'OK';

    ui.alert(
      'Publicación Exitosa',
      `Se publicaron ${activeItems.length} novedades activas.\n` +
        `Editor: ${editorEmail} | Commit: ${shortSha}\n\n` +
        'Los cambios se verán en la web en aproximadamente 45 a 60 segundos.',
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert('Error en la Publicación', err.message, ui.ButtonSet.OK);
  }
}

/**
 * Publica la pestana de Actividades hacia data/actividades.json.
 */
function publicarActividades() {
  const ui = SpreadsheetApp.getUi();

  try {
    const editorEmail = validarUsuarioAutorizado();
    const activeItems = construirActividadesActivas();
    const jsonStr = JSON.stringify(activeItems, null, 2);
    const remote = getGitHubFile('data/actividades.json');

    if (!hasRemoteContentChanged(remote, jsonStr)) {
      ui.alert(
        'Sin cambios pendientes',
        `Las ${activeItems.length} actividades publicadas ya coinciden con lo que está en la web.`,
        ui.ButtonSet.OK
      );
      return;
    }

    const msg = 'content: update academic activities calendar via content manager';
    const res = commitGitHubFile('data/actividades.json', jsonStr, msg, remote.sha);
    const shortSha = res.commit ? res.commit.sha.substring(0, 7) : 'OK';

    ui.alert(
      'Publicación Exitosa',
      `Se publicaron ${activeItems.length} actividades activas.\n` +
        `Editor: ${editorEmail} | Commit: ${shortSha}\n\n` +
        'Los cambios se verán en la web en aproximadamente 45 a 60 segundos.',
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert('Error en la Publicación', err.message, ui.ButtonSet.OK);
  }
}

/**
 * Sincroniza Novedades y Actividades en un unico commit atomico (solo si hubo cambios).
 */
function sincronizarTodo() {
  const ui = SpreadsheetApp.getUi();

  try {
    const editorEmail = validarUsuarioAutorizado();
    const newsItems = construirNovedadesActivas();
    const eventItems = construirActividadesActivas();

    const newsJson = JSON.stringify(newsItems, null, 2);
    const eventsJson = JSON.stringify(eventItems, null, 2);

    const remoteNews = getGitHubFile('data/novedades.json');
    const remoteEvents = getGitHubFile('data/actividades.json');

    const newsChanged = hasRemoteContentChanged(remoteNews, newsJson);
    const eventsChanged = hasRemoteContentChanged(remoteEvents, eventsJson);

    if (!newsChanged && !eventsChanged) {
      ui.alert(
        'Sin cambios pendientes',
        'Tanto Novedades como Actividades ya están actualizadas en la web.',
        ui.ButtonSet.OK
      );
      return;
    }

    let shortSha = 'OK';
    if (newsChanged && eventsChanged) {
      const commitData = commitMultipleGitHubFiles(
        [
          { path: 'data/novedades.json', jsonContent: newsJson },
          { path: 'data/actividades.json', jsonContent: eventsJson }
        ],
        'content: sync news and activities via content manager'
      );
      shortSha = commitData.sha ? commitData.sha.substring(0, 7) : 'OK';
    } else if (newsChanged) {
      const res = commitGitHubFile(
        'data/novedades.json',
        newsJson,
        'content: update news and calls via content manager',
        remoteNews.sha
      );
      shortSha = res.commit ? res.commit.sha.substring(0, 7) : 'OK';
    } else {
      const res = commitGitHubFile(
        'data/actividades.json',
        eventsJson,
        'content: update academic activities calendar via content manager',
        remoteEvents.sha
      );
      shortSha = res.commit ? res.commit.sha.substring(0, 7) : 'OK';
    }

    ui.alert(
      'Sincronización Exitosa',
      `Novedades activas: ${newsItems.length} (${newsChanged ? 'actualizado' : 'sin cambios'})\n` +
        `Actividades activas: ${eventItems.length} (${eventsChanged ? 'actualizado' : 'sin cambios'})\n` +
        `Editor: ${editorEmail} | Commit: ${shortSha}\n\n` +
        'Los cambios se verán en la web en aproximadamente 45 a 60 segundos.',
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert('Error en la Sincronización', err.message, ui.ButtonSet.OK);
  }
}
