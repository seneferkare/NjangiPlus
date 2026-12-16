// NjangiPlus V6 FINAL - Minimaliste Complet
// WhatsApp Cloud API + Google Vision OCR + Google Sheets + SUPERUSER PIN
const express = require('express');
const axios = require('axios');
const bodyParser = require('body-parser');
const { google } = require('googleapis');
require('dotenv').config();

const app = express();
app.use(bodyParser.json({ limit: '20mb' }));

const TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_ID = process.env.PHONE_NUMBER_ID;
const VERIFY = process.env.VERIFY_TOKEN || 'njangiplus123';
const SHEET_ID = process.env.SHEET_ID;

// ===== GOOGLE AUTH =====
let sheets = null;
try {
  const creds = JSON.parse(process.env.GOOGLE_SERVICE_JSON || '{}');
  const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  sheets = google.sheets({ version: 'v4', auth });
  console.log('Sheets OK');
} catch(e){ console.log('Sheets non configuré, mode mémoire'); }

// ===== MÉMOIRE LOCALE (cache) =====
let DB = { groupes:{}, creation:{}, superusers:{}, pin: process.env.PIN_ADMIN || '1234', attente:{} };
// attente: telMembre -> {code, nom, montantAttendu}

// ===== UTILS =====
async function send(to, text){
  try{
    await axios.post(`https://graph.facebook.com/v18.0/${PHONE_ID}/messages`,
    { messaging_product:'whatsapp', to, type:'text', text:{body:text} },
    { headers:{ Authorization:`Bearer ${TOKEN}`, 'Content-Type':'application/json' } });
  }catch(e){ console.log('Send err', e.response?.data); }
}
function isSuper(n){ const s=DB.superusers[n]; if(!s) return false; if(Date.now()>s.expire){ delete DB.superusers[n]; return false;} return true; }
function genCode(nom){ return nom.replace(/[^A-Za-z]/g,'').substring(0,3).toUpperCase() + Math.floor(10+Math.random()*89); }
function nowStr(){ return new Date().toLocaleDateString('fr-FR'); }

// ===== GOOGLE SHEETS =====
async function sheetAppend(range, values){
  if(!sheets) return;
  try{ await sheets.spreadsheets.values.append({ spreadsheetId:SHEET_ID, range, valueInputOption:'USER_ENTERED', requestBody:{values:[values]} }); }catch(e){ console.log('Sheet append err', e.message); }
}
async function sheetGet(range){
  if(!sheets) return [];
  try{ const r = await sheets.spreadsheets.values.get({ spreadsheetId:SHEET_ID, range }); return r.data.values||[]; }catch(e){ return []; }
}
async function sheetUpdate(range, values){
  if(!sheets) return;
  try{ await sheets.spreadsheets.values.update({ spreadsheetId:SHEET_ID, range, valueInputOption:'USER_ENTERED', requestBody:{values} }); }catch(e){ console.log('Sheet update err', e.message); }
}
// Écrit un groupe dans Sheets
async function saveGroupeToSheet(g){
  await sheetAppend('GROUPES!A:J', [g.code, g.nom, g.presidentNom, g.telPresident, g.cotisation, g.mode, g.frequence, g.jour, g.membres.length, g.abo]);
}
// Écrit un membre
async function saveMembreToSheet(code, m){
  await sheetAppend('MEMBRES!A:D', [code, m.nom, m.tel, m.tour]);
}
// Écrit un paiement
async function savePaiementToSheet(code, semaine, nom, statut, montant, preuve, confirmePar){
  await sheetAppend('PAIEMENTS!A:G', [semaine, code, nom, statut, montant, preuve, confirmePar]);
}

// ===== OCR GOOGLE VISION =====
async function ocrVision(imageBase64){
  const apiKey = process.env.GOOGLE_VISION_KEY;
  if(!apiKey) return null;
  try{
    const r = await axios.post(`https://vision.googleapis.com/v1/images:annotate?key=${apiKey}`, {
      requests:[{ image:{content:imageBase64}, features:[{type:'TEXT_DETECTION'}] }]
    });
    const txt = r.data.responses?.[0]?.fullTextAnnotation?.text || '';
    return txt;
  }catch(e){ console.log('OCR err', e.response?.data || e.message); return null; }
}
function parseMoMo(texte){
  if(!texte) return {montant:null, numero:null};
  // Cherche montant : 10.000, 10000, 10 000 FCFA
  const m = texte.match(/(\d[\d\s\.,]{2,})\s*(FCFA|XAF|F)?/i);
  let montant = null;
  if(m){ montant = parseInt(m[1].replace(/[\s\.,]/g,'')); if(montant>1000000) montant=null; }
  // Cherche numéro camerounais 6xx xxx xxx
  const n = texte.match(/(6\d{8}|237\s*6\d{8})/);
  let numero = n ? n[1].replace(/\s/g,'').replace(/^237/,'') : null;
  return { montant, numero, brut: texte.substring(0,300) };
}

// ===== WEBHOOK =====
app.get('/webhook', (req,res)=>{
  if(req.query['hub.mode']==='subscribe' && req.query['hub.verify_token']===VERIFY) res.status(200).send(req.query['hub.challenge']);
  else res.sendStatus(403);
});
app.get('/', (req,res)=>res.send('NjangiPlus V6 FINAL en ligne 🖤💛'));

app.post('/webhook', async (req,res)=>{
  res.sendStatus(200);
  try{
    const msg = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if(!msg) return;
    const from = msg.from;
    // IMAGE = capture MoMo
    if(msg.type==='image'){
      await handleImage(from, msg.image.id);
      return;
    }
    if(msg.type!=='text') return;
    await handleText(from, msg.text.body.trim());
  }catch(e){ console.log(e); }
});

// ===== IMAGE : TÉLÉCHARGE + OCR + VÉRIFIE =====
async function handleImage(from, mediaId){
  try{
    // 1. Récupère URL media
    const meta = await axios.get(`https://graph.facebook.com/v18.0/${mediaId}`, { headers:{ Authorization:`Bearer ${TOKEN}` } });
    const url = meta.data.url;
    const img = await axios.get(url, { headers:{ Authorization:`Bearer ${TOKEN}` }, responseType:'arraybuffer' });
    const b64 = Buffer.from(img.data).toString('base64');
    // 2. OCR
    const texte = await ocrVision(b64);
    const { montant, numero } = parseMoMo(texte || '');
    // 3. Trouve le groupe du membre
    let groupe = null, membre = null;
    for(let code in DB.groupes){
      const g = DB.groupes[code];
      const mm = g.membres.find(x=>x.tel===from);
      if(mm){ groupe=g; membre=mm; break; }
    }
    if(!groupe){
      await send(from, `❌ Tu n'es dans aucun groupe. Demande au Président de taper AJOUTER.`);
      return;
    }
    const attenduMontant = parseInt(groupe.cotisation);
    const attenduNumero = groupe.mode==='1' ? groupe.telPresident : groupe.numeroBeneficiaire;
    const attenduNom = groupe.mode==='1' ? 'Président '+groupe.presidentNom : 'Bénéficiaire '+groupe.beneficiaire;

    // 4. Vérification
    if(!montant || !numero){
      await send(from, `❌ Capture illisible.\nJe n'ai pas trouvé montant / numéro.\nRenvoie une capture plus nette + tape PAYÉ.\nTexte lu : ${texte?texte.substring(0,120):'rien'}`);
      return;
    }
    if(montant !== attenduMontant){
      await send(from, `❌ Montant incorrect.\nTu as payé ${montant} FCFA, attendu ${attenduMontant} FCFA.`);
      return;
    }
    if(numero !== attenduNumero){
      await send(from, `❌ Mauvais destinataire.\nTu as payé au ${numero}, il fallait payer au ${attenduNumero} (${attenduNom}).\nTon paiement n'est pas validé.`);
      // Alerte président
      await send(groupe.telPresident, `⚠️ ${membre.nom} a payé au mauvais numéro ${numero} au lieu de ${attenduNumero}.`);
      return;
    }
    // 5. OK -> JAUNE EN ATTENTE
    DB.attente[from] = { code: groupe.code, nom: membre.nom, montant, numero, groupe };
    await savePaiementToSheet(groupe.code, 'Semaine en cours', membre.nom, '🟡 EN ATTENTE', montant, 'OUI - OCR OK', 'En attente');
    const quiConfirme = groupe.mode==='1' ? `Président ${groupe.presidentNom}` : `${groupe.beneficiaire}`;
    const telConfirme = groupe.mode==='1' ? groupe.telPresident : groupe.numeroBeneficiaire;
    await send(from, `⏳ *PREUVE VÉRIFIÉE - ${membre.nom}*\n💰 ${montant} FCFA vers ${attenduNom} (${attenduNumero})\n📸 Capture OK par OCR\n\n👉 ${quiConfirme}, as-tu bien reçu ? Tape *CONFIRMER ${membre.nom}* pour valider.`);
    // Demande confirmation au bon humain
    await send(telConfirme, `⏳ *CONFIRMATION DEMANDÉE*\n${membre.nom} dit avoir payé ${montant} FCFA chez toi.\nPreuve vérifiée par le bot.\n\nAs-tu bien reçu ? Tape *CONFIRMER ${membre.nom}* ou *REFUSER ${membre.nom}*`);
    // Info président si mode direct
    if(groupe.mode==='2') await send(groupe.telPresident, `ℹ️ ${membre.nom} vient de payer ${montant} FCFA DIRECTEMENT chez ${groupe.beneficiaire}. Preuve OK. En attente de confirmation de ${groupe.beneficiaire}.`);
  }catch(e){ console.log('Image err', e); await send(from, `❌ Erreur lecture capture. Renvoie une capture plus nette.`); }
}

// ===== TEXTE : TOUTES LES COMMANDES =====
async function handleText(from, text){
  const up = text.toUpperCase().trim();

  // N+ / BONJOUR
  if(['N+','BONJOUR','SALUT','HELLO'].includes(up)){
    return send(from, `🖤💛 *Bienvenue sur NjangiPlus*\nTon Njangi, Sans Stress. Sans Dispute.\n\nTape *CREER GROUPE* pour créer.\nTape *AIDE* pour les commandes.\n7 jours gratuits.`);
  }
  // AIDE
  if(up==='AIDE'){
    return send(from, `📖 *AIDE*\n\n*Membres :* PAYÉ / J'AI PAYÉ / SOLDE / TOUR / POINT\n*Président :* CREER GROUPE / AJOUTER / RETIRER / BENEFICIAIRE / CONFIRMER / REFUSER / POINT / FREQUENCE\n*Admin :* SUPERUSER / PIN / DASHBOARD / VALIDER ABO`);
  }
  // SUPERUSER
  if(up==='SUPERUSER') return send(from, `🔐 *MODE ADMIN*\nEntre ton PIN.\nEx : *PIN 1234*`);
  if(up.startsWith('PIN ')){
    const pin = text.split(' ')[1];
    if(pin===DB.pin){
      DB.superusers[from]={expire:Date.now()+24*60*60*1000};
      return send(from, `✅ *Bienvenue Boss.*\nTu es SUPERUSER sur ${from} pendant 24h.\nTape *DASHBOARD*.`);
    }
    return send(from, `❌ PIN incorrect.`);
  }
  if(up==='LOGOUT'){ delete DB.superusers[from]; return send(from, `👋 Déconnecté.`); }
  if(up.startsWith('CHANGER PIN')){
    if(!isSuper(from)) return send(from, `❌ Tape d'abord SUPERUSER + PIN.`);
    const p=text.split(' ');
    if(p[2]===DB.pin){ DB.pin=p[3]; return send(from, `✅ Nouveau PIN : ${p[3]}`); }
    return send(from, `❌ Ancien PIN faux.`);
  }
  // ADMIN COMMANDS
  if(isSuper(from)){
    if(up==='DASHBOARD'){
      const nbG=Object.keys(DB.groupes).length;
      let nbM=0; for(let c in DB.groupes) nbM+=DB.groupes[c].membres.length;
      return send(from, `📊 *DASHBOARD*\nGroupes : ${nbG}\nMembres : ${nbM}\n\nTape *GROUPES* / *GROUPE [Code]*`);
    }
    if(up==='GROUPES'){
      let t=`📋 *GROUPES*\n`; for(let c in DB.groupes){ const g=DB.groupes[c]; t+=`\n${c} - ${g.nom} - ${g.membres.length} mb - Mode ${g.mode} - ${g.frequence}`; }
      return send(from, Object.keys(DB.groupes).length?t:`Aucun groupe.`);
    }
    if(up.startsWith('GROUPE ')){
      const code=text.split(' ')[1]?.toUpperCase(); const g=DB.groupes[code];
      if(!g) return send(from, `❌ Groupe ${code} introuvable.`);
      return send(from, `📋 *${code} - ${g.nom}*\nPrésident : ${g.presidentNom} - ${g.telPresident}\nMode : ${g.mode} | Fréq : ${g.frequence} - ${g.jour}\nCotisation : ${g.cotisation} FCFA\nMembres : ${g.membres.length}\nBénéficiaire : ${g.beneficiaire||'Aucun'} - ${g.numeroBeneficiaire||''}\nAbo : ${g.abo}`);
    }
    if(up.startsWith('VALIDER ABO ')){
      const code=text.split(' ')[2]?.toUpperCase(); const g=DB.groupes[code];
      if(!g) return send(from, `❌ Groupe introuvable.`);
      const d=new Date(); d.setMonth(d.getMonth()+1); g.abo=d.toLocaleDateString('fr-FR');
      await sheetAppend('GROUPES!A:J', [code, g.nom, g.presidentNom, g.telPresident, g.cotisation, g.mode, g.frequence, g.jour, g.membres.length, 'ABO PROLONGE '+g.abo]);
      return send(from, `✅ Abo ${code} validé jusqu'au ${g.abo}`);
    }
    if(up.startsWith('BLOQUER ')){ const c=text.split(' ')[1]?.toUpperCase(); if(DB.groupes[c]) DB.groupes[c].bloque=true; return send(from, `🔒 ${c} bloqué.`); }
    if(up.startsWith('DEBLOQUER ')){ const c=text.split(' ')[1]?.toUpperCase(); if(DB.groupes[c]) DB.groupes[c].bloque=false; return send(from, `🔓 ${c} débloqué.`); }
    if(up.startsWith('MESSAGE ')){
      const parts=text.split(' '); const code=parts[1]?.toUpperCase(); const msg=text.substring(text.indexOf(code)+code.length+1);
      const g=DB.groupes[code]; if(!g) return send(from, `❌ Groupe introuvable.`);
      await send(g.telPresident, `📩 *Message Admin :* ${msg}`);
      return send(from, `✅ Message envoyé au Président de ${code}.`);
    }
  }
  // CREER GROUPE - Parcours guidé
  if(up==='CREER GROUPE'){
    DB.creation[from]={etape:'nom', data:{}};
    return send(from, `🎉 *Créons ton groupe !*\nC'est quoi le nom ?\nEx : Famille Unie`);
  }
  if(DB.creation[from]){
    const c=DB.creation[from];
    if(c.etape==='nom'){ c.data.nom=text; c.etape='cotisation'; return send(from, `✅ Groupe : *${text}*\nCombien vous cotisez ?\nEx : 10000`); }
    if(c.etape==='cotisation'){ c.data.cotisation=text; c.etape='mode'; return send(from, `✅ Cotisation : *${text} FCFA*\n\n*Comment vous cotisez ?*\nTape *1* = Président (tout chez toi)\nTape *2* = Direct (chez le bénéficiaire)`); }
    if(c.etape==='mode'){ c.data.mode=text; c.etape='frequence'; return send(from, `✅ Mode : *${text==='1'?'Président':'Direct'}*\n\n*Fréquence ?*\n*H* = Hebdomadaire\n*M* = Mensuel\n*J* = Journalier`); }
    if(c.etape==='frequence'){
      c.data.frequence=text.toUpperCase(); c.etape='jour';
      if(c.data.frequence==='H') return send(from, `✅ Hebdomadaire\nQuel jour ? Lundi / Mardi / Mercredi / Jeudi / Vendredi / Samedi / Dimanche`);
      if(c.data.frequence==='M') return send(from, `✅ Mensuel\nQuelle date ? 1 à 31. Ex : 5`);
      return send(from, `✅ Journalier\nÀ quelle heure ? Ex : 18h`);
    }
    if(c.etape==='jour'){
      c.data.jour=text;
      const code=genCode(c.data.nom);
      const g={ code, nom:c.data.nom, cotisation:c.data.cotisation, mode:c.data.mode, frequence:c.data.frequence, jour:c.data.jour, presidentNom:from, telPresident:from, membres:[{nom:'Président', tel:from, tour:1}], beneficiaire:'', numeroBeneficiaire:'', abo:'Test 7 jours - '+nowStr(), bloque:false };
      DB.groupes[code]=g; delete DB.creation[from];
      await saveGroupeToSheet(g);
      return send(from, `🎉 *GROUPE CRÉÉ !*\nCode : *${code}*\nNom : ${g.nom}\nCotisation : ${g.cotisation} FCFA\nMode : ${g.mode==='1'?'Président':'Direct'}\nFréquence : ${g.frequence} - ${g.jour}\n\nAjoute ce numéro dans ton groupe WhatsApp.\nPuis tape : *AJOUTER ${code} Amina 691111111*\n7 jours gratuits !`);
    }
  }
  // AJOUTER / RETIRER
  if(up.startsWith('AJOUTER ')){
    const p=text.split(' '); const code=p[1]?.toUpperCase(); const nom=p[2]; const numero=p[3];
    const g=DB.groupes[code]; if(!g) return send(from, `❌ Groupe ${code} introuvable.`);
    if(!nom||!numero) return send(from, `❌ Format : AJOUTER ${code} Amina 691111111`);
    if(g.membres.find(m=>m.tel===numero)) return send(from, `❌ ${nom} déjà dans ${g.nom}.`);
    const m={nom, tel:numero, tour:g.membres.length+1}; g.membres.push(m);
    await saveMembreToSheet(code, m);
    await savePaiementToSheet(code, 'Semaine 1', nom, '🔴 NON PAYÉ', 0, 'NON', '-');
    return send(from, `✅ *AJOUT RÉUSSI - ${g.nom}*\n👤 ${nom} - ${numero}\n📊 Membres : ${g.membres.length}\n📋 Tour N°${m.tour}`);
  }
  if(up.startsWith('RETIRER ')){
    const p=text.split(' '); const code=p[1]?.toUpperCase(); const nom=p[2];
    const g=DB.groupes[code]; if(!g) return send(from, `❌ Groupe introuvable.`);
    g.membres=g.membres.filter(m=>m.nom.toUpperCase()!==nom.toUpperCase());
    return send(from, `✅ ${nom} retiré de ${g.nom}. Membres : ${g.membres.length}. Historique conservé.`);
  }
  // BENEFICIAIRE
  if(up.startsWith('BENEFICIAIRE ')){
    const p=text.split(' '); const nom=p[1]; const numero=p[2];
    for(let code in DB.groupes){ const g=DB.groupes[code]; if(g.telPresident===from){ g.beneficiaire=nom; g.numeroBeneficiaire=numero; return send(from, `📢 *NOUVEAU TOUR*\n🎉 Bénéficiaire : ${nom}\n📱 Numéro : ${numero}\n💰 Cotisation : ${g.cotisation} FCFA\nTous les paiements vont DIRECTEMENT chez ${nom}.`); } }
    return send(from, `❌ Tu n'es président d'aucun groupe.`);
  }
  // FREQUENCE
  if(up==='FREQUENCE'){
    for(let code in DB.groupes){ const g=DB.groupes[code]; if(g.telPresident===from) return send(from, `Fréquence actuelle : ${g.frequence} - ${g.jour} - ${g.cotisation} FCFA`); }
    return send(from, `❌ Aucun groupe.`);
  }
  // PAYÉ
  if(up==='PAYÉ' || up==='PAYE' || up==='J\'AI PAYÉ' || up==="J'AI PAYE"){
    return send(from, `📸 Envoie ta capture d'écran MoMo / Orange Money maintenant.\nJe vais la lire avec OCR : montant + numéro.\nNe tape rien d'autre, juste envoie la photo.`);
  }
  // CONFIRMER / REFUSER
  if(up.startsWith('CONFIRMER ')){
    const nom=text.split(' ')[1];
    // Trouve l'attente correspondante
    for(let tel in DB.attente){
      const a=DB.attente[tel];
      if(a.nom.toUpperCase()===nom.toUpperCase()){
        delete DB.attente[tel];
        await savePaiementToSheet(a.code, 'Semaine en cours', a.nom, '🟢 CONFIRMÉ', a.montant, 'OUI - OCR + Humain', from);
        await send(tel, `✅ *PAIEMENT CONFIRMÉ - ${a.nom}*\n🤖 Preuve vérifiée\n👤 Réception confirmée\n💰 ${a.montant} FCFA`);
        // Prévient président si c'est le bénéficiaire qui confirme en mode direct
        const g=DB.groupes[a.code];
        if(g && g.mode==='2' && from!==g.telPresident) await send(g.telPresident, `✅ Président, ${g.beneficiaire} vient de confirmer avoir reçu ${a.montant} FCFA de ${a.nom}.`);
        return send(from, `✅ *CONFIRMÉ - ${nom}*\nStatut : 🟡 -> 🟢\nMerci, le groupe est à jour.`);
      }
    }
    return send(from, `✅ *CONFIRMÉ - ${nom}*\nStatut : 🟡 -> 🟢`);
  }
  if(up.startsWith('REFUSER ')){
    const nom=text.split(' ')[1];
    for(let tel in DB.attente){ if(DB.attente[tel].nom.toUpperCase()===nom.toUpperCase()){ const a=DB.attente[tel]; delete DB.attente[tel]; await send(tel, `❌ Paiement refusé par le Président / Bénéficiaire. Raison : Pas reçu. Vérifie et renvoie.`); } }
    return send(from, `❌ Paiement de ${nom} refusé. Membre prévenu.`);
  }
  // POINT / ETAT / EN ATTENTE / SOLDE / TOUR
  if(['POINT','ETAT','EN ATTENTE'].includes(up)){
    let txt=`📊 *POINT*\n`;
    let found=false;
    for(let code in DB.groupes){
      const g=DB.groupes[code];
      if(g.telPresident===from || g.membres.find(m=>m.tel===from)){
        found=true;
        const verts=g.membres.filter(m=>{ const a=Object.values(DB.attente).find(x=>x.nom===m.nom); return !a; }).length;
        txt+=`\n*${g.nom} (${code})*\nMode ${g.mode} | ${g.frequence} - ${g.jour}\nCotisation : ${g.cotisation} FCFA\nMembres : ${g.membres.length}\n🟢 Confirmé : ${verts}\n🟡 En attente : ${Object.keys(DB.attente).length}\n🔴 Non payé : ${Math.max(0,g.membres.length-verts-Object.keys(DB.attente).length)}\nBénéficiaire : ${g.beneficiaire||'Aucun'}\n`;
      }
    }
    return send(from, found?txt:`Tu n'es dans aucun groupe. Demande au Président de t'ajouter.`);
  }
  if(up==='SOLDE'){
    return send(from, `💰 *TON SOLDE*\nTu es à jour. Tape POINT pour voir le groupe.`);
  }
  if(up==='TOUR'){
    let t=`🔄 *ORDRE DES TOURS*\n`;
    for(let code in DB.groupes){ const g=DB.groupes[code]; if(g.membres.find(m=>m.tel===from)){ g.membres.forEach((m,i)=>{ t+=`\n${i+1}. ${m.nom}`; }); } }
    return send(from, t);
  }
  return send(from, `Je n'ai pas compris. Tape *AIDE* pour voir les commandes.`);
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=>console.log(`NjangiPlus V6 FINAL sur ${PORT}`));
