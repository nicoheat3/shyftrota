import { t as tr, getLang, setLang } from "./i18n.js";
import { useState, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { supabase, openedFromRecoveryLink, resetTokenHash, recoveryLinkError } from "./lib/supabaseClient.js";
import { ForgotPassword, SetPasswordScreen, ChangePasswordModal, ResetFromLink } from "./password.jsx";
import { VolumePanel, CoverBadge, suggestCover, coverageForDay, shiftBucket, seedThresholds, DEFAULT_THRESHOLDS } from "./volume.jsx";
import { Settings } from "./settings.jsx";
import { AltSchedule, LayoutPicker, getLayout, saveLayout, hasLocalLayout } from "./layouts.jsx";
import { SetupChecklist, BulkAddTeam, setupGet, setupSet } from "./onboarding.jsx";
import { PublishBar, NotPosted } from "./publish.jsx";
import { NotificationSettings, sendNotification } from "./notify.jsx";
import { refreshPush } from "./push.js";

// ── localStorage polyfill (safety net for restrictive environments) ──
(function() {
  try { localStorage.setItem('__test__','1'); localStorage.removeItem('__test__'); }
  catch(e) {
    var _store = {};
    window.localStorage = {
      getItem:    function(k){ return _store.hasOwnProperty(k) ? _store[k] : null; },
      setItem:    function(k,v){ _store[k] = String(v); },
      removeItem: function(k){ delete _store[k]; },
      clear:      function(){ _store = {}; },
      key:        function(i){ return Object.keys(_store)[i]||null; },
      get length(){ return Object.keys(_store).length; }
    };
  }
})();

const DAYS = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];

// ── Security Utilities ────────────────────────────────
// NOTE: localStorage-based. Phase 2 moves to Supabase Auth with JWT tokens.

// ── 2. Strong password validation ────────────────────
function validatePassword(pw) {
  if (!pw || pw.length < 8)          return "Password must be at least 8 characters.";
  if (!/[A-Z]/.test(pw))             return "Must include at least one uppercase letter.";
  if (!/[a-z]/.test(pw))             return "Must include at least one lowercase letter.";
  if (!/[0-9]/.test(pw))             return "Must include at least one number.";
  if (!/[^A-Za-z0-9]/.test(pw))      return "Must include at least one special character (!@#$%...).";
  return null; // null = valid
}

// ── 3. Input sanitization ─────────────────────────────
function sanitize(str) {
  if (!str) return "";
  return String(str)
    .replace(/</g,  "&lt;")
    .replace(/>/g,  "&gt;")
    .replace(/"/g,  "&quot;")
    .replace(/'/g,  "&#x27;")
    .replace(/\//g, "&#x2F;")
    .slice(0, 500);
}

// ── 4. Rate limiting with exponential backoff + lockout ──
var _loginAttempts = {};
var LOCKOUT_THRESHOLDS = [
  { after:5,  lockMins:15  },
  { after:10, lockMins:60  },
  { after:20, lockMins:720 }, // 12 hours
];
function checkRateLimit(email) {
  var now = Date.now();
  var key = email.toLowerCase().trim();
  var d   = _loginAttempts[key] || { count:0, lockedUntil:0 };
  // Check if still locked
  if (d.lockedUntil && now < d.lockedUntil) return false;
  // Reset after lockout expires
  if (d.lockedUntil && now >= d.lockedUntil) d = { count:0, lockedUntil:0 };
  d.count++;
  // Apply lockout thresholds
  for (var i = LOCKOUT_THRESHOLDS.length - 1; i >= 0; i--) {
    if (d.count >= LOCKOUT_THRESHOLDS[i].after) {
      d.lockedUntil = now + LOCKOUT_THRESHOLDS[i].lockMins * 60 * 1000;
      break;
    }
  }
  _loginAttempts[key] = d;
  return !d.lockedUntil || now >= d.lockedUntil;
}

function getRateLimitMinutes(email) {
  var key = (email||"").toLowerCase().trim();
  var d   = _loginAttempts[key];
  if (!d || !d.lockedUntil) return 0;
  return Math.max(0, Math.ceil((d.lockedUntil - Date.now()) / 60000));
}

function getLoginAttempts(email) {
  var d = _loginAttempts[(email||"").toLowerCase().trim()];
  return d ? d.count : 0;
}

// ── 5. Audit log ──────────────────────────────────────
function writeAudit(action, detail, userId) {
  try {
    var log = JSON.parse(localStorage.getItem("sr_audit") || "[]");
    log.push({ ts:Date.now(), action:action, detail:detail, uid:userId||"system" });
    if (log.length > 500) log = log.slice(-500); // keep last 500 entries
    localStorage.setItem("sr_audit", JSON.stringify(log));
  } catch(e) {}
  // Shared copy in Supabase. The database fills in who and which property
  // from the session; "system" events have no session, so they stay local.
  if (userId && userId !== "system") {
    try {
      supabase.rpc("log_audit", { p_action: action, p_detail: detail == null ? null : String(detail) })
        .then(function(res){ if (res.error) console.error("audit log save failed:", res.error); });
    } catch(e) {}
  }
}
function auditDay(iso) { if (!iso) return ""; var d = new Date(iso+"T00:00:00"); return isNaN(d) ? iso : (d.getMonth()+1)+"/"+d.getDate()+"/"+String(d.getFullYear()).slice(2); }
function auditRange(a, b) { return auditDay(a) + (b && b !== a ? " to "+auditDay(b) : ""); }

// ── 6. localStorage tamper detection ─────────────────
function verifyStorageIntegrity() {
  try {
    var accounts = JSON.parse(localStorage.getItem("sr_acc") || "[]");
    // Flag if any account suddenly has admin role that wasn't there before
    var adminCount = accounts.filter(function(a){ return a.role==="admin"; }).length;
    if (adminCount > 10) {
      // Suspicious — too many admins, possible tampering
      writeAudit("SECURITY_ALERT", "Unusual admin count detected: " + adminCount, "system");
    }
  } catch(e) {}
}

// Run integrity check on load
try { verifyStorageIntegrity(); } catch(e) {}

// ── 7. Session timeout: 8h inactivity ────────────────
var _lastActivity = Date.now();
function touchActivity() { _lastActivity = Date.now(); }
function isSessionExpired() { return Date.now() - _lastActivity > 8 * 60 * 60 * 1000; }
document.addEventListener("click",      touchActivity);
document.addEventListener("keydown",    touchActivity);
document.addEventListener("touchstart", touchActivity);
const SHIFTS = ["Morning 6-2","Day 9-5","Evening 2-10","Night 10-6"];
const ROLES = ["Nurse","Receptionist","Caregiver","Host/Hostess","Server","Supervisor"];
const PTO_TYPES = ["Vacation","Sick Day","Personal","Unpaid Leave","Other"];
const ATTEND = ["Absent","Running Late","Leaving Early","Other"];

const INDUSTRIES = {
 hospitality: { label:"Hospitality", roles:["Host/Hostess","Server","Bartender","Busser","Manager","Supervisor"], icon:"🏨" }, restaurant: { label:"Restaurant", roles:["Server","Cook","Dishwasher","Host","Bartender","Shift Lead","Manager"], icon:"🍽️" }, healthcare: { label:"Healthcare", roles:["Nurse","CNA","Receptionist","Caregiver","Doctor","Admin","Supervisor"], icon:"🏥" }, retail: { label:"Retail", roles:["Sales Associate","Cashier","Stock Clerk","Supervisor","Manager","Keyholder"], icon:"🛍️" }, general: { label:"General", roles:["Employee","Team Lead","Supervisor","Manager","Admin"], icon:"🏢" },
};

// Features still in beta. Properties in the beta program (properties.beta_program,
// set by ShyftRota only) can switch these on in Settings. To add one: put it here,
// then show its tab or button only when isBetaOn("<id>"). Remove it from this list
// once it's ready for everyone.
const BETA_FEATURES = [
  // { id:"supplies", label:"Supplies", desc:"Staff request what's running low, you approve the next order." },
];

const PAYROLL_PROVIDERS = [
  { id:"paychex",   label:"Paychex",       color:"#E85D04" },
  { id:"adp",       label:"ADP",           color:"#D00000" },
  { id:"gusto",     label:"Gusto",         color:"#25A244" },
  { id:"toast",     label:"Toast Payroll", color:"#FF4C00" },
  { id:"square",    label:"Square Payroll",color:"#000000" },
  { id:"paylocity", label:"Paylocity",     color:"#0057B8" },
  { id:"paycom",    label:"Paycom",        color:"#006BB6" },
  { id:"kronos",    label:"UKG / Kronos",  color:"#6B21A8" },
  { id:"rippling",  label:"Rippling",      color:"#FACC15" },
  { id:"other",     label:"Other / Custom",color:"#6B7280" },
];

const SC = {
 "Morning 6-2": { bg:"var(--sc-am-bg)", text:"var(--sc-am-text)", border:"var(--sc-am-border)", dot:"var(--sc-am-dot)" }, "Day 9-5": { bg:"var(--sc-mid-bg)", text:"var(--sc-mid-text)", border:"var(--sc-mid-border)", dot:"var(--sc-mid-dot)" }, "Evening 2-10": { bg:"var(--sc-pm-bg)", text:"var(--sc-pm-text)", border:"var(--sc-pm-border)", dot:"var(--sc-pm-dot)" }, "Night 10-6": { bg:"var(--sc-nt-bg)", text:"var(--sc-nt-text)", border:"var(--sc-nt-border)", dot:"var(--sc-nt-dot)" },
};

const SEED_EMP = [
  { id:1, name:"Amara Osei",       role:"Nurse",        avail:["Mon","Tue","Wed","Thu","Fri"], max:40, dept:"fd" },
  { id:2, name:"Diego Vargas",     role:"Server",       avail:["Wed","Thu","Fri","Sat","Sun"], max:32, dept:"fb" },
  { id:3, name:"Priya Nair",       role:"Receptionist", avail:["Mon","Tue","Thu","Fri"],       max:35, dept:"fd" },
  { id:4, name:"Luca Moretti",     role:"Caregiver",    avail:["Mon","Wed","Fri","Sat"],       max:30, dept:"hk" },
  { id:5, name:"Sophie Laurent",   role:"Host/Hostess", avail:["Tue","Wed","Thu","Sat","Sun"], max:28, dept:"fb" },
  { id:6, name:"James Okafor",     role:"Supervisor",   avail:["Mon","Tue","Wed","Thu","Fri","Sat","Sun"], max:45, dept:"hk" },
  { id:7, name:"Yuki Tanaka",      role:"Nurse",        avail:["Mon","Tue","Sat","Sun"],       max:36, dept:"fd" },
  { id:8, name:"Fatima Al-Rashid", role:"Caregiver",    avail:["Tue","Thu","Fri","Sat"],       max:32, dept:"hk" },
];
const SEED_SCHED = {
 Mon:{1:"Morning 6-2",3:"Day 9-5",6:"Evening 2-10"}, Tue:{2:"Day 9-5",5:"Evening 2-10",7:"Morning 6-2"}, Wed:{1:"Day 9-5",4:"Evening 2-10",6:"Morning 6-2"}, Thu:{3:"Morning 6-2",8:"Day 9-5",6:"Night 10-6"}, Fri:{1:"Evening 2-10",2:"Day 9-5",4:"Morning 6-2"}, Sat:{5:"Day 9-5",7:"Evening 2-10",8:"Morning 6-2"}, Sun:{2:"Night 10-6",5:"Day 9-5",6:"Evening 2-10"},
};
const SEED_SWAPS = [
 { id:1, fromId:2, from:"Diego Vargas", toId:5, to:"Sophie Laurent", day:"Thu", shift:"Day 9-5", reason:"Family event", status:"pending" }, { id:2, fromId:7, from:"Yuki Tanaka", toId:1, to:"Amara Osei", day:"Sat", shift:"Evening 2-10", reason:"Medical appointment", status:"pending" },
];
const SEED_SHIFTS = [
 { id:"Morning 6-2", label:"Morning", start:"06:00", end:"14:00" }, { id:"Day 9-5", label:"Day", start:"09:00", end:"17:00" }, { id:"Evening 2-10", label:"Evening", start:"14:00", end:"22:00" }, { id:"Night 10-6", label:"Night", start:"22:00", end:"06:00" },
];

const SEED_DEPTS = [
  { id:"fd",  name:"Front Desk",  color:"#1A1714", linked:["hk"] },
  { id:"hk",  name:"Housekeeping",color:"#10B981", linked:["fd"] },
  { id:"fb",  name:"Food & Beverage", color:"#F59E0B", linked:[] },
];

function ld(k, fb) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : fb; } catch(e) { return fb; } }
function sv(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch(e) {} }

function isoDate(d) {
 var y = d.getFullYear();
 var m = String(d.getMonth()+1).padStart(2,"0");
 var dd = String(d.getDate()).padStart(2,"0");
 return y+"-"+m+"-"+dd;
}
// "2026-10-02" -> "Fri, Oct 2" (adds the year only if it isn't this year)
function fmtReqDate(iso) {
 if (!iso) return "";
 var d = new Date(iso + "T00:00:00");
 if (isNaN(d)) return iso;
 var opts = { weekday:"short", month:"short", day:"numeric" };
 if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
 return d.toLocaleDateString(undefined, opts);
}

// The property's configured first-day-of-week, as a JS Date.getDay() number
// (0=Sun..6=Sat). Defaults to Monday (1), matching the app's original
// behavior. The component keeps this in sync with the loaded property
// setting on every render — see APP_WEEK_START_DOW = weekStartDow below.
var APP_WEEK_START_DOW = 1;
var DOW_TO_DAYNAME = {0:"Sun",1:"Mon",2:"Tue",3:"Wed",4:"Thu",5:"Fri",6:"Sat"};

// DAYS rotated so index 0 matches the property's configured start day.
// For the default Monday start this is identical to DAYS itself.
function orderedDays() {
 var startName = DOW_TO_DAYNAME[APP_WEEK_START_DOW] || "Mon";
 var i = DAYS.indexOf(startName);
 if (i < 0) i = 0;
 return DAYS.slice(i).concat(DAYS.slice(0, i));
}

function mapOpenShift(r) {
 var d = new Date(r.work_date+"T00:00:00");
 return { id:r.id, workDate:r.work_date, day:DAYS[(d.getDay()+6)%7], shift:r.shift_id, role:r.role||"", note:r.note||"",
  postedBy:r.posted_name||"", claimedBy:r.claimed_by!=null?Number(r.claimed_by):null, claimedName:r.claimed_name||"", status:r.status };
}
function openDateLabel(s) {
 var d = new Date(s.workDate+"T00:00:00");
 return s.day+" "+(d.getMonth()+1)+"/"+d.getDate();
}
// Which week offset (0 = this week) a date falls in.
function weekOffForDate(dateStr) {
 var d = new Date(dateStr+"T00:00:00");
 d.setDate(d.getDate() - ((d.getDay() - APP_WEEK_START_DOW + 7) % 7));
 return Math.round((d - getWeekStart(0)) / (7*86400000));
}

function dayToISODate(weekOffset, day) {
 var dayIdx = orderedDays().indexOf(day);
 var weekStart = getWeekStart(weekOffset);
 var d = new Date(weekStart);
 d.setDate(weekStart.getDate() + dayIdx);
 return isoDate(d);
}

function getWeekStart(offset) {
 var now = new Date();
 var day = now.getDay();
 var diff = (day - APP_WEEK_START_DOW + 7) % 7;
 var start = new Date(now);
 start.setDate(now.getDate() - diff + (offset || 0) * 7);
 start.setHours(0, 0, 0, 0);
 return start;
}

function fmtWeekRange(offset) {
 var s = getWeekStart(offset);
 var e = new Date(s);
 e.setDate(s.getDate() + 6);
 var mo = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
 return mo[s.getMonth()] + " " + s.getDate() + " - " + mo[e.getMonth()] + " " + e.getDate() + ", " + e.getFullYear();
}

function getDayDate(dayIdx, weekOffset) {
 var s = getWeekStart(weekOffset);
 var d = new Date(s);
 d.setDate(s.getDate() + dayIdx);
 var mo = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
 return mo[d.getMonth()] + " " + d.getDate();
}

function getTZ() {
 try { return new Date().toLocaleTimeString("en-us",{timeZoneName:"short"}).split(" ").pop(); } catch(e) { return ""; }
}

function deptInk(c) { if (!c || typeof document === "undefined" || document.documentElement.getAttribute("data-theme") !== "dark") return c; var m = /^#?([0-9a-f]{6})$/i.exec(String(c)); if (!m) return c; var n = parseInt(m[1], 16); var l = (0.299*((n>>16)&255) + 0.587*((n>>8)&255) + 0.114*(n&255)) / 255; return l < 0.45 ? "var(--muted)" : c; }
function initials(name) { return name.split(" ").map(function(n){ return n[0]; }).join("").toUpperCase(); }

var AVATAR_PAL = ["#1A1714","#2E2A26","#EC4899","#F59E0B","#10B981","#3B82F6","#EF4444","#14B8A6","#F97316","#84CC16"];
function avatarBg(id) { return AVATAR_PAL[String(id).charCodeAt(0) % AVATAR_PAL.length]; }
// Curated, easily-distinguishable palette for admin-assigned employee colors.
// Only one green so employees don't keep landing on the same shade by default.
var EMP_COLOR_CHOICES = ["#EC4899","#F59E0B","#3B82F6","#EF4444","#8B5CF6","#14B8A6","#F97316","#0EA5E9","#DC2626","#7C3AED","#059669","#D97706"];

function fmtAgo(ts) {
 var diff = Date.now() - ts;
 if (diff < 60000) return "just now";
 if (diff < 3600000) return Math.floor(diff/60000) + "m ago";
 if (diff < 86400000) return new Date(ts).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
 return new Date(ts).toLocaleDateString();
}

function getPunchStatus(punch, shiftDefs) {
  if (punch.type === "lunch_out") return { label:"Lunch Out", bg:"var(--xFEF9C3)", color:"var(--x854D0E)", border:"var(--xFDE047)" };
  if (punch.type === "lunch_in")  return { label:"Lunch In",  bg:"var(--xDBEAFE)", color:"var(--x1E40AF)", border:"var(--xBFDBFE)" };
  if (punch.type === "out") return { label:"Out", bg:"var(--xF1F5F9)", color:"var(--x334155)", border:"var(--xCBD5E1)" };
  // For clock-in: compare against scheduled shift start
  if (punch.type === "in" && punch.shift) {
    var def = shiftDefs.find(function(d){ return d.id === punch.shift; });
    if (def) {
      var parts = def.start.split(":").map(Number);
      var scheduledMs = (parts[0] * 60 + parts[1]) * 60000;
      var punchDate = new Date(punch.ts);
      var punchMs   = (punchDate.getHours() * 60 + punchDate.getMinutes()) * 60000;
      var diffMin   = (punchMs - scheduledMs) / 60000;
      if (diffMin <= 5)  return { label:"On Time", bg:"var(--xECFDF5)", color:"var(--x065F46)", border:"var(--x6EE7B7)" };
      if (diffMin <= 15) return { label:"Late ("  +Math.round(diffMin)+"m)", bg:"var(--xFFFBEB)", color:"var(--x92400E)", border:"var(--xFDE68A)" };
      return { label:"Very Late ("+Math.round(diffMin)+"m)", bg:"var(--xFEF2F2)", color:"var(--x991B1B)", border:"var(--xFCA5A5)" };
    }
  }
  return { label:"In", bg:"var(--xECFDF5)", color:"var(--x065F46)", border:"var(--x6EE7B7)" };
}

// Convert HH:MM to 12-hour format using device locale
function to12(t) {
  if (!t || typeof t !== "string" || !t.includes(":")) return t || "";
  if (!t) return "";
  var parts = t.split(":"); var h = parseInt(parts[0]); var m = parts[1];
  var ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  return h + ":" + m + " " + ap;
}

// Get actual shift duration in hours from shiftDefs
function shiftHours(shiftId, shiftDefs) {
  var def = shiftDefs && shiftDefs.find(function(d){ return d.id===shiftId; });
  if (!def) return 8;
  var sp = def.start.split(":"); var ep = def.end.split(":");
  var mins = (parseInt(ep[0])*60+parseInt(ep[1])) - (parseInt(sp[0])*60+parseInt(sp[1]));
  if (mins <= 0) mins += 1440;
  return paidHours(mins/60, def.paidLunch);
}
// Every shift over 5 hours includes a 30-minute unpaid lunch, so an 8.5-hour
// shift (7:00a–3:30p) counts as 8 paid hours toward the weekly max.
var LUNCH_HOURS = 0.5;
// Shift types marked "paid lunch" (e.g. night audit, who can't leave the
// desk) skip the deduction.
function paidHours(clockHours, paidLunch) {
  var h = (!paidLunch && clockHours > 5) ? clockHours - LUNCH_HOURS : clockHours;
  return Math.round(h*10)/10;
}
// Sum actual hours for an employee across the week
function isPaidLunch(shiftId, shiftDefs) {
  var def = shiftDefs && shiftDefs.find(function(d){ return d.id===shiftId; });
  return !!(def && def.paidLunch);
}
function weekHours(empId, weekSched, shiftDefs) {
  var total = 0;
  ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].forEach(function(d){
    var sh = weekSched[d] && weekSched[d][empId];
    if (sh) total += shiftHours(sh, shiftDefs);
  });
  return Math.round(total*10)/10;
}

// Returns "Label HH:MM-HH:MM" using live shiftDefs, falling back to shift name
// Get custom time override key
function overrideKey(weekOff, day, eid) { return dayToISODate(weekOff, day)+"_"+eid; }

function getShiftLabel(shiftId, shiftDefs, full) {
  if (!shiftId) return "";
  var def = shiftDefs && shiftDefs.find(function(d){ return d.id===shiftId; });
  if (!def) return shiftId;
  if (full) return (def.label||shiftId) + " " + def.start + "-" + def.end;
  return def.start + "-" + def.end;
}

function exportCSV(emps, sched) {
 var rows = [["Employee","Role"].concat(DAYS).concat(["Total Hours"])];
 emps.forEach(function(e) {
 var row = [e.name, e.role];
 var h = 0;
 DAYS.forEach(function(d) { var s = (sched[d] && sched[d][e.id]) || ""; row.push(s); if(s) h+=8; });
 row.push(h);
 rows.push(row);
 });
 var csv = rows.map(function(r){ return r.map(function(v){ return '"'+String(v).replace(/"/g,'""')+'"'; }).join(","); }).join("\n");
 var a = document.createElement("a");
 a.href = URL.createObjectURL(new Blob([csv],{type:"text/csv"}));
 a.download = "ShyftRota.csv";
 a.click();
}

// Design tokens
var T = {
 bg:"var(--bg)", surface:"var(--surface)", border:"var(--border)", text:"var(--text)", muted:"var(--muted)", faint:"var(--faint)", accent:"var(--accent)", accentL:"var(--accentL)", accent2:"var(--accent2)", danger:"var(--danger)", dangerL:"var(--dangerL)", success:"var(--success)", successL:"var(--successL)", warning:"var(--warning)", warningL:"var(--warningL)", raised:"var(--raised)", onAccent:"var(--onAccent)",
};
var CARD = { background:T.surface, border:"1px solid "+T.border, borderRadius:"var(--r-card)", padding:20, boxShadow:"var(--shadow)", boxSizing:"border-box", overflow:"hidden" };
var INP = { width:"100%", background:T.surface, border:"1px solid "+T.border, borderRadius:"var(--r-ctl)", padding:"9px 12px", color:T.text, fontSize:13, outline:"none", fontFamily:"inherit", boxSizing:"border-box" };
var TINP = { width:"100%", background:T.surface, border:"1px solid "+T.border, borderRadius:"var(--r-ctl)", padding:"8px 8px", color:T.text, fontSize:13, outline:"none", fontFamily:"inherit", textAlign:"center", fontWeight:600, boxSizing:"border-box", maxWidth:"100%" };
var LBL = { fontSize:11, color:T.muted, display:"block", marginBottom:5, fontWeight:600, letterSpacing:"0.04em", textTransform:"uppercase" };
var BTN = { background:T.accent, border:"none", borderRadius:"var(--r-ctl)", padding:"8px 16px", color:T.onAccent, cursor:"pointer", fontSize:13, fontWeight:600, fontFamily:"inherit" };
var GBTN = { background:"transparent", border:"1px solid "+T.border, borderRadius:"var(--r-ctl)", padding:"8px 16px", color:T.muted, cursor:"pointer", fontSize:13, fontWeight:500, fontFamily:"inherit" };
// Shorthand style snippets
var PILL = { borderRadius:20 };
var ROW = { display:"flex", alignItems:"center" };
var F600 = { fontSize:13, fontWeight:600 };
var F500 = { fontSize:12, color:T.muted };
var F400 = { fontSize:11, color:T.faint };
var BADGE = function(bg,color){ return { padding:"3px 9px", borderRadius:20, fontSize:12, fontWeight:600, background:bg, color:color }; };

// ── Icons ─────────────────────────────────────────────
// One consistent line-icon set (24px grid, 1.75 stroke) instead of emoji,
// which render differently on every phone and read as unfinished.
var ICONS = {
 calendar:      [["rect",3,5,18,16,2],["path","M16 3v4M8 3v4M3 10h18"]],
 calendarCheck: [["rect",3,5,18,16,2],["path","M16 3v4M8 3v4M3 10h18M9 15l2 2 4-4"]],
 users:         [["circle",9,8,3.5],["path","M2.5 20c0-3.5 3-5.5 6.5-5.5s6.5 2 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 7M18 14.8c2.2.6 3.5 2.4 3.5 5.2"]],
 building:      [["rect",4,3,16,18,1],["path","M9 7h1M14 7h1M9 11h1M14 11h1M9 15h1M14 15h1M10 21v-3h4v3"]],
 plusSquare:    [["rect",3,3,18,18,2],["path","M12 8v8M8 12h8"]],
 clipboard:     [["rect",5,4,14,17,2],["path","M9 2h6v4H9zM9 11h6M9 15h4"]],
 clock:         [["circle",12,12,9],["path","M12 7v5l3 2"]],
 list:          [["path","M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"]],
 message:       [["path","M4 5h16v11H9l-5 4z"]],
 terminal:      [["rect",3,4,18,16,2],["path","M7 10l3 2-3 2M12 15h5"]],
 eye:           [["path","M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"],["circle",12,12,3]],
 sun:           [["circle",12,12,4],["path","M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"]],
 swap:          [["path","M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"]],
 phone:         [["path","M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"]],
 login:         [["path","M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"]],
 logout:        [["path","M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"]],
 sliders:       [["path","M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"],["circle",16,6,2],["circle",10,12,2],["circle",18,18,2]],
 lock:          [["rect",5,11,14,10,2],["path","M8 11V7a4 4 0 0 1 8 0v4"]],
 alert:         [["path","M12 3L2 20h20zM12 10v4M12 17h.01"]],
 ban:           [["circle",12,12,9],["path","M5.6 5.6l12.8 12.8"]],
 file:          [["path","M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5"]],
 check:         [["path","M5 12l5 5L20 7"]],
 menu:          [["path","M4 6h16M4 12h16M4 18h16"]],
};
function Icon({ name, size, color, style }) {
 var parts = ICONS[name] || ICONS.list;
 var sz = size || 16;
 return (
  <svg width={sz} height={sz} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" style={{ display:"block", flexShrink:0, ...(style||{}) }} aria-hidden="true">
   {parts.map(function(p, i){
    if (p[0] === "rect")   return <rect key={i} x={p[1]} y={p[2]} width={p[3]} height={p[4]} rx={p[5]} />;
    if (p[0] === "circle") return <circle key={i} cx={p[1]} cy={p[2]} r={p[3]} />;
    return <path key={i} d={p[1]} />;
   })}
  </svg>
 );
}


// ── Date Picker ──────────────────────────────────────
function DatePicker({ value, onChange, rangeEnd, onRangeEnd, allowRange, onClose }) {
 var today = new Date();
 var initY = value ? parseInt(value.split("-")[0]) : today.getFullYear();
 var initM = value ? parseInt(value.split("-")[1])-1 : today.getMonth();
 var [vy, setVy] = useState(initY);
 var [vm, setVm] = useState(initM);
 var [hov, setHov] = useState(null);

 var MNAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
 var YEARS = [];
 for (var y = today.getFullYear()-1; y <= today.getFullYear()+3; y++) YEARS.push(y);

 function daysInMonth(y,m) { return new Date(y, m+1, 0).getDate(); }
 function firstDay(y,m) { return new Date(y, m, 1).getDay(); }

 function toStr(d) {
 return vy + "-" + String(vm+1).padStart(2,"0") + "-" + String(d).padStart(2,"0");
 }

 function isStart(d) { return value && toStr(d) === value; }
 function isEnd(d) { return rangeEnd && toStr(d) === rangeEnd; }
 function inRange(d) {
 if (!allowRange || !value || !rangeEnd) return false;
 var dt = toStr(d);
 return dt > value && dt < rangeEnd;
 }
 function isHover(d) {
 if (!allowRange || !value || rangeEnd || !hov) return false;
 var dt = toStr(d);
 return dt > value && dt <= hov;
 }

 function handleDay(d) {
 var s = toStr(d);
 if (!allowRange) { onChange(s); if (onClose) onClose(); return; }
 if (!value || (value && rangeEnd)) { onChange(s); if (onRangeEnd) onRangeEnd(null); }
 else if (s <= value) { onChange(s); if (onRangeEnd) onRangeEnd(null); }
 else { if (onRangeEnd) onRangeEnd(s); }
 }

 function prevMonth() {
 if (vm === 0) { setVy(vy-1); setVm(11); } else setVm(vm-1);
 }
 function nextMonth() {
 if (vm === 11) { setVy(vy+1); setVm(0); } else setVm(vm+1);
 }

 var total = daysInMonth(vy, vm);
 var start = firstDay(vy, vm);
 var cells = [];
 for (var i = 0; i < start; i++) cells.push(null);
 for (var d = 1; d <= total; d++) cells.push(d);
 while (cells.length % 7 !== 0) cells.push(null);

 return (
 <div style={{ position:"absolute", zIndex:500, background:T.surface, border:"1px solid "+T.border, borderRadius:12, boxShadow:"0 8px 24px rgba(0,0,0,0.12)", padding:16, minWidth:280, top:"100%", left:0, marginTop:4 }}>
 <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:12 }}>
 <button onClick={prevMonth} style={{ ...GBTN, padding:"4px 10px", fontSize:16 }}>&#8249;</button>
 <div style={{ display:"flex", gap:8 }}>
 <select value={vm} onChange={function(e){setVm(Number(e.target.value));}} style={{ ...INP, width:"auto", padding:"4px 8px" }}>
 {MNAMES.map(function(m,i){ return <option key={m} value={i}>{m}</option>; })}
 </select>
 <select value={vy} onChange={function(e){setVy(Number(e.target.value));}} style={{ ...INP, width:"auto", padding:"4px 8px" }}>
 {YEARS.map(function(yr){ return <option key={yr}>{yr}</option>; })}
 </select>
 </div>
 <button onClick={nextMonth} style={{ ...GBTN, padding:"4px 10px", fontSize:16 }}>&#8250;</button>
 </div>
 <div style={{ display:"grid", gridTemplateColumns:"repeat(7,1fr)", gap:2, marginBottom:4 }}>
 {["Su","Mo","Tu","We","Th","Fr","Sa"].map(function(dn){
 return <div key={dn} style={{ textAlign:"center", fontSize:11, fontWeight:600, color:T.faint, padding:"4px 0" }}>{dn}</div>;
 })}
 </div>
 <div style={{ display:"grid", gridTemplateColumns:"repeat(7,1fr)", gap:2 }}>
 {cells.map(function(d, idx) {
 if (!d) return <div key={idx} />;
 var active = isStart(d) || isEnd(d);
 var inR = inRange(d);
 var inH = isHover(d);
 return (
 <button key={idx} onClick={function(){handleDay(d);}}
 onMouseEnter={function(){setHov(toStr(d));}} onMouseLeave={function(){setHov(null);}}
 style={{ padding:"6px 0", border:"none", borderRadius:6, cursor:"pointer", fontSize:13, fontWeight:active?600:400, background:active?T.accent:(inR||inH)?T.accentL:"transparent", color:active?"white":(inR||inH)?T.accent:T.text }}>
 {d}
 </button>
 );
 })}
 </div>
 {allowRange && value && (
 <div style={{ marginTop:10, fontSize:11, color:T.muted, borderTop:"1px solid "+T.border, paddingTop:8 }}>
 {rangeEnd ? (value + " to " + rangeEnd) : ("From: " + value + " - pick end")}
 <button onClick={function(){onChange(null); if(onRangeEnd) onRangeEnd(null);}} style={{ marginLeft:8, fontSize:11, color:T.danger, background:"none", border:"none", cursor:"pointer" }}>Clear</button>
 </div>
 )}
 </div>
 );
}

function DateInput({ label, value, onChange, rangeEnd, onRangeEnd, allowRange, placeholder }) {
 var [open, setOpen] = useState(false);
 var ref = useRef(null);

 useEffect(function() {
 function close(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }
 document.addEventListener("mousedown", close);
 return function() { document.removeEventListener("mousedown", close); };
 }, []);

 var display = value ? (rangeEnd ? (value + " to " + rangeEnd) : value) : "";

 return (
 <div ref={ref} style={{ position:"relative" }}>
 {label && <label style={LBL}>{label}</label>}
 <div onClick={function(){setOpen(function(o){return !o;});}} style={{ ...INP, cursor:"pointer", display:"flex", alignItems:"center", justifyContent:"space-between" }}>
 <span style={{ color:display ? T.text : T.faint }}>{display || placeholder || "Select date"}</span>
 <Icon name="calendar" size={14} />
 </div>
 {open && <DatePicker value={value} onChange={onChange} rangeEnd={rangeEnd} onRangeEnd={onRangeEnd} allowRange={allowRange} onClose={function(){setOpen(false);}} />}
 </div>
 );
}

// ── Toast ─────────────────────────────────────────────
function Toast({ toast }) {
 if (!toast) return null;
 var styles = {
 success: { bg:T.successL, border:"var(--x6EE7B7)", color:"var(--x065F46)", icon:"✓" }, error: { bg:T.dangerL, border:"var(--xFCA5A5)", color:"var(--x991B1B)", icon:"✕" }, info: { bg:T.accentL, border:"var(--xF0A898)", color:"var(--x3730A3)", icon:"i" }, };
 var s = styles[toast.type] || styles.success;
 return (
 <div style={{ position:"fixed", top:16, right:16, zIndex:9999, display:"flex", alignItems:"center", gap:8, padding:"10px 16px", borderRadius:10, fontSize:13, fontWeight:500, background:s.bg, border:"1px solid "+s.border, color:s.color, boxShadow:"0 4px 12px rgba(0,0,0,0.12)", animation:"sIn .2s" }}>
 <span style={{ fontWeight:700 }}>{s.icon}</span> {toast.msg}
 </div>
 );
}

// ── Confirm Modal ─────────────────────────────────────
function Confirm({ show, title, body, onOk, onCancel }) {
 if (!show) return null;
 return (
 <div className="sr-backdrop" style={{ position:"fixed", inset:0, background:"rgba(15,23,42,0.45)", zIndex:1000, display:"flex", alignItems:"center", justifyContent:"center", padding:20 }}>
 <div className="sr-sheet" style={{ ...CARD, maxWidth:360, width:"100%", textAlign:"center" }}>
 <div style={{ marginBottom:12, display:"flex", justifyContent:"center", color:T.warning }}><Icon name="alert" size={34} /></div>
 <div style={{ fontWeight:700, fontSize:17, color:T.text, marginBottom:8 }}>{title}</div>
 <div style={{ fontSize:13, color:T.muted, marginBottom:22, lineHeight:1.6 }}>{body}</div>
 <div style={{ display:"flex", gap:8, justifyContent:"center" }}>
 <button onClick={onOk} style={{ ...BTN, background:T.danger }}>Confirm</button>
 <button onClick={onCancel} style={GBTN}>Cancel</button>
 </div>
 </div>
 </div>
 );
}

// ── Badge ─────────────────────────────────────────────
function Badge({ status }) {
 var map = { pending:{bg:"var(--xFEF9C3)",color:"var(--x854D0E)"}, approved:{bg:T.successL,color:"var(--x065F46)"}, rejected:{bg:T.dangerL,color:"var(--x991B1B)"}, expired:{bg:"var(--xF1EFEC)",color:"var(--x6B6460)"}, cancelled:{bg:"var(--xF1EFEC)",color:"var(--x6B6460)"} };
 var labels = { rejected:"Declined", denied:"Declined", expired:"Expired", cancelled:"Cancelled" };
 var s = map[status] || map.pending;
 return <span style={{ padding:"2px 8px", borderRadius:20, fontSize:11, fontWeight:600, background:s.bg, color:s.color, textTransform:"capitalize" }}>{tr(labels[status] || status)}</span>;
}

// ── AI Chat ───────────────────────────────────────────
// ── AI Usage limiter helpers ─────────────────────────
var AI_DAILY_LIMIT = 10;
function getAIUsage(uid) {
  try {
    var key = "sr_ai_" + uid;
    var data = JSON.parse(localStorage.getItem(key) || "null");
    var today = new Date().toDateString();
    if (!data || data.date !== today) return { count:0, date:today };
    return data;
  } catch(e) { return { count:0, date:new Date().toDateString() }; }
}
function incAIUsage(uid) {
  try {
    var key  = "sr_ai_" + uid;
    var data = getAIUsage(uid);
    data.count++;
    localStorage.setItem(key, JSON.stringify(data));
  } catch(e) {}
}

function AIChat({ emps, sched, user, volSummary }) {
  var [msgs, setMsgs] = useState([{ role:"assistant", text:"Hi " + user.name.split(" ")[0] + "! I can help with scheduling conflicts, coverage suggestions, and staffing decisions. What do you need?" }]);
  var [input, setInput] = useState("");
  var [loading, setLoading] = useState(false);
  var [usage, setUsage] = useState(function(){ return getAIUsage(user.id); });
  var ref = useRef(null);
  useEffect(function(){ if(ref.current) ref.current.scrollIntoView({behavior:"smooth"}); }, [msgs]);

  var remaining = AI_DAILY_LIMIT - usage.count;
  var limitHit  = remaining <= 0;

  function send() {
    if (!input.trim() || loading || limitHit) return;
    var msg = input.trim();
    setInput("");
    setLoading(true);
    incAIUsage(user.id);
    var newUsage = getAIUsage(user.id);
    setUsage(newUsage);
    setMsgs(function(p){ return p.concat([{role:"user",text:msg}]); });
    var ctx = "You are an AI scheduling assistant for a hospitality/healthcare business. Employees: " + JSON.stringify(emps.map(function(e){return{name:e.name,role:e.role,avail:e.avail,max:e.max};})) + ". Be concise and practical." + (volSummary ? " This week's expected volume and the cover it calls for: " + volSummary + "." : "");
    var history = msgs.slice(1).map(function(m){ return {role:m.role==="user"?"user":"assistant",content:m.text}; }).concat([{role:"user",content:msg}]);
    fetch("https://api.anthropic.com/v1/messages", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({model:"claude-sonnet-4-20250514",max_tokens:800,system:ctx,messages:history})
    }).then(function(r){return r.json();}).then(function(data){
      var reply = data.content ? data.content.map(function(b){return b.text||"";}).join("") : "Sorry, try again.";
      setMsgs(function(p){return p.concat([{role:"assistant",text:reply}]);});
      setLoading(false);
    }).catch(function(){
      setMsgs(function(p){return p.concat([{role:"assistant",text:"Something went wrong. Try again."}]);});
      setLoading(false);
    });
  }

  return (
    <div style={{ display:"flex", flexDirection:"column", height:"100%", minHeight:380, ...CARD, padding:0, overflow:"hidden" }}>
      <div style={{ padding:"12px 16px", borderBottom:"1px solid "+T.border, display:"flex", alignItems:"center", justifyContent:"space-between" }}>
        <div style={{ display:"flex", alignItems:"center", gap:9 }}>
          <div style={{ width:28, height:28, borderRadius:8, background:"linear-gradient(135deg,var(--xC84B31),var(--xE05C40))", display:"flex", alignItems:"center", justifyContent:"center", color:"white" }}><Icon name="terminal" size={15} /></div>
          <div><div style={{ fontWeight:700, fontSize:13 }}>Schedule AI</div><div style={{ color:T.faint, fontSize:10 }}>Powered by Claude</div></div>
        </div>
        <div style={{ fontSize:11, fontWeight:600, padding:"3px 9px", borderRadius:20, background:remaining<=3?T.dangerL:T.accentL, color:remaining<=3?T.danger:T.accent, border:"1px solid "+(remaining<=3?"var(--xFCA5A5)":"var(--xF5C5BB)") }}>
          {limitHit ? "Limit reached" : remaining + " / " + AI_DAILY_LIMIT + " left today"}
        </div>
      </div>
      <div style={{ flex:1, overflowY:"auto", padding:13, display:"flex", flexDirection:"column", gap:9 }}>
        {msgs.map(function(m,i){
          return (
            <div key={i} style={{ display:"flex", justifyContent:m.role==="user"?"flex-end":"flex-start" }}>
              <div style={{ maxWidth:"82%", padding:"9px 13px", borderRadius:m.role==="user"?"14px 14px 4px 14px":"14px 14px 14px 4px", background:m.role==="user"?T.accent:T.bg, color:m.role==="user"?"white":T.text, fontSize:13, lineHeight:1.6, border:m.role==="assistant"?"1px solid "+T.border:"none", whiteSpace:"pre-wrap" }}>{m.text}</div>
            </div>
          );
        })}
        {loading && (
          <div style={{ display:"flex" }}>
            <div style={{ background:T.bg, border:"1px solid "+T.border, borderRadius:"14px 14px 14px 4px", padding:"9px 13px" }}>
              <span style={{ display:"inline-flex", gap:4 }}>
                {[0,1,2].map(function(i){ return <span key={i} style={{ width:5, height:5, borderRadius:"50%", background:T.accent, display:"inline-block", animation:"bounce 1s "+String(i*.2)+"s infinite" }} />; })}
              </span>
            </div>
          </div>
        )}
        {limitHit && (
          <div style={{ textAlign:"center", padding:"16px", background:T.dangerL, borderRadius:10, border:"1px solid var(--xFCA5A5)" }}>
            <div style={{ marginBottom:6, display:"flex", justifyContent:"center", color:T.faint }}><Icon name="ban" size={20} /></div>
            <div style={{ fontSize:13, fontWeight:600, color:T.danger }}>Daily limit reached</div>
            <div style={{ fontSize:12, color:T.muted, marginTop:4 }}>You have used all {AI_DAILY_LIMIT} AI messages for today. Resets at midnight.</div>
          </div>
        )}
        <div ref={ref} />
      </div>
      <div style={{ padding:"10px 14px", borderTop:"1px solid "+T.border, display:"flex", gap:7 }}>
        <input value={input} onChange={function(e){setInput(e.target.value);}} onKeyDown={function(e){if(e.key==="Enter")send();}} placeholder={limitHit?"Daily limit reached — resets at midnight":"Ask about conflicts, coverage..."} disabled={limitHit} style={{ ...INP, fontSize:13, opacity:limitHit?0.5:1 }} />
        <button onClick={send} disabled={loading || !input.trim() || limitHit} style={{ ...BTN, width:36, height:36, padding:0, display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0, opacity:(input.trim()&&!limitHit) ? 1 : 0.5 }}>&#8594;</button>
      </div>
    </div>
  );
}

// ── Team Chat ─────────────────────────────────────────
// Messages live in Supabase (chat_messages) and arrive live through
// Supabase Realtime. "general" is the team channel; a DM channel is
// "dm:<smaller employee id>:<larger employee id>" so both people share it.
// The database only returns DMs you're part of.
function chatDmKey(a, b) {
  var x = Number(a), y = Number(b);
  return "dm:" + Math.min(x, y) + ":" + Math.max(x, y);
}
// Admin-only view of the shared audit log (audit_log table, newest first).
var AUDIT_LABELS = {
 LOGIN_SUCCESS:"Signed in", SCHEDULE_PUBLISHED:"Posted schedule", SCHEDULE_UNPUBLISHED:"Unposted schedule",
 PASSWORD_CHANGED:"Changed password", ACCOUNT_DELETED:"Deleted account", PTO_ADDED_BY_ADMIN:"Added time off",
 SWAP_REQUESTED:"Requested swap", SWAP_APPROVED:"Approved swap", SWAP_DECLINED:"Declined swap", SWAP_REOPENED:"Reopened swap",
 TIME_OFF_REQUESTED:"Requested time off", TIME_OFF_APPROVED:"Approved time off", TIME_OFF_DECLINED:"Declined time off",
 TIME_OFF_CANCELLED:"Cancelled time off", TIME_OFF_REOPENED:"Reopened time off", CALL_IN:"Called in",
 OPEN_SHIFT_POSTED:"Posted open shift", OPEN_SHIFT_CLAIMED:"Claimed open shift", OPEN_SHIFT_APPROVED:"Approved open shift",
 COVERAGE_ASSIGNED:"Assigned coverage", TEMPLATE_SAVED:"Saved template", TEMPLATE_APPLIED:"Applied template", PUNCH_ADDED:"Added punch", PUNCH_EDITED:"Edited punch", PUNCH_DELETED:"Deleted punch", FORCE_CLOCK_OUT:"Clocked someone out"
};
function ActivityLog({ user }) {
 var [rows, setRows] = useState([]);
 var [state, setState] = useState("loading"); // loading | ready | error
 var [limit, setLimit] = useState(50);
 function load(n) {
  setState("loading");
  supabase.from("audit_log").select("*").eq("property_id", user.property_id)
   .order("created_at", { ascending:false }).limit(n)
   .then(function(res){
    if (res.error) { console.error("load audit log failed:", res.error); setState("error"); return; }
    setRows(res.data || []); setState("ready");
   });
 }
 useEffect(function(){ load(limit); }, [user.property_id, limit]);
 return (
  <div style={{ ...CARD, marginTop:14 }}>
   <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, marginBottom:12 }}>
    <div>
     <div style={{ fontSize:14, fontWeight:700, color:T.text }}>Activity log</div>
     <div style={{ fontSize:12, color:T.muted, marginTop:2 }}>Who did what, from every phone. Only admins see this.</div>
    </div>
    <button onClick={function(){ load(limit); }} style={{ ...GBTN, fontSize:12, minHeight:36 }}>Refresh</button>
   </div>
   {state==="error" && <div style={{ fontSize:13, color:T.danger }}>Couldn't load the log. Check your connection.</div>}
   {state!=="error" && rows.length===0 && <div style={{ fontSize:13, color:T.faint }}>{state==="loading" ? "Loading…" : "Nothing recorded yet."}</div>}
   <div style={{ display:"flex", flexDirection:"column" }}>
    {rows.map(function(r){
     var when = new Date(r.created_at);
     return (
      <div key={r.id} style={{ padding:"9px 0", borderTop:"1px solid "+T.border, fontSize:13, lineHeight:1.45 }}>
       <div style={{ display:"flex", justifyContent:"space-between", gap:10 }}>
        <span style={{ color:T.text }}><strong>{r.actor_name || "Someone"}</strong> {(AUDIT_LABELS[r.action] || r.action).toLowerCase()}</span>
        <span style={{ color:T.faint, fontSize:11, whiteSpace:"nowrap" }}>{when.toLocaleDateString([], { month:"numeric", day:"numeric" })} {when.toLocaleTimeString([], { hour:"numeric", minute:"2-digit" })}</span>
       </div>
       {r.detail && <div style={{ color:T.muted, fontSize:12, marginTop:2, wordBreak:"break-word" }}>{r.detail}</div>}
      </div>
     );
    })}
   </div>
   {state==="ready" && rows.length >= limit && <button onClick={function(){ setLimit(limit + 100); }} style={{ ...GBTN, width:"100%", marginTop:10, fontSize:12 }}>Show more</button>}
  </div>
 );
}
// "Add to calendar": a private subscription link (api/calendar.js) so shifts
// show up in Apple/Google Calendar and update when the schedule changes.
function CalendarSync() {
 var [open, setOpen] = useState(false);
 var [token, setToken] = useState(null);
 var [state, setState] = useState("idle"); // idle | loading | ready | error
 var [resetArmed, setResetArmed] = useState(false);
 var [copied, setCopied] = useState(false);
 function load(rpc) {
  setState("loading");
  supabase.rpc(rpc).then(function(res){
   if (res.error || !res.data) { console.error(rpc+" failed:", res.error); setState("error"); return; }
   setToken(res.data); setState("ready"); setResetArmed(false);
  });
 }
 var host = typeof window !== "undefined" ? window.location.host : "app.shyftrota.com";
 var https = token ? "https://"+host+"/api/calendar?t="+token : "";
 var webcal = token ? "webcal://"+host+"/api/calendar?t="+token : "";
 var google = token ? "https://calendar.google.com/calendar/r?cid="+encodeURIComponent(webcal) : "";
 function copy() {
  try { navigator.clipboard.writeText(https).then(function(){ setCopied(true); setTimeout(function(){ setCopied(false); }, 2000); }); } catch(e) {}
 }
 var LINK = { ...BTN, fontSize:12, padding:"8px 12px", textDecoration:"none", display:"inline-flex", alignItems:"center", justifyContent:"center", flex:"1 1 140px" };
 return (
  <div style={{ ...CARD, marginTop:14 }}>
   <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10 }}>
    <div>
     <div style={{ fontSize:14, fontWeight:700, color:T.text }}>{tr("Add shifts to your calendar")}</div>
     <div style={{ fontSize:12, color:T.muted, marginTop:2 }}>{tr("Your posted shifts show up in your phone's calendar and update on their own.")}</div>
    </div>
    {!open && <button onClick={function(){ setOpen(true); if (!token) load("get_calendar_token"); }} style={{ ...GBTN, fontSize:12, flexShrink:0 }}>{tr("Set up")}</button>}
   </div>
   {open && (
    <div style={{ marginTop:12 }}>
     {state==="loading" && <div style={{ fontSize:13, color:T.faint }}>{tr("Getting your link…")}</div>}
     {state==="error" && <div style={{ fontSize:13, color:T.danger }}>{tr("Couldn't get your calendar link. Check your connection and try again.")}</div>}
     {state==="ready" && (
      <div>
       <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
        <a href={webcal} style={LINK}>{tr("Apple Calendar")}</a>
        <a href={google} target="_blank" rel="noopener noreferrer" style={LINK}>{tr("Google Calendar")}</a>
        <button onClick={copy} style={{ ...GBTN, fontSize:12, flex:"1 1 140px" }}>{tr(copied ? "Copied" : "Copy link")}</button>
       </div>
       <div style={{ fontSize:11, color:T.faint, marginTop:10, lineHeight:1.5 }}>
        {tr("Apple opens Calendar and asks to subscribe. Google opens in your browser; tap Add. Calendars check for changes every hour or so (Google can take longer). Only posted weeks show, and days off are left out.")}
       </div>
       <div style={{ fontSize:11, color:T.faint, marginTop:8, lineHeight:1.5 }}>
        {tr("This link is private to you; anyone with it can see your shifts.")}{" "}
        <button onClick={function(){ if (!resetArmed) { setResetArmed(true); return; } load("reset_calendar_token"); }} style={{ background:"none", border:"none", padding:0, color:resetArmed?T.danger:T.accent, fontSize:11, fontWeight:600, cursor:"pointer", fontFamily:"inherit" }}>{tr(resetArmed ? "Tap again to reset (old link stops working)" : "Reset link")}</button>
       </div>
      </div>
     )}
    </div>
   )}
  </div>
 );
}
function TeamChat({ user, emps }) {
  var [channel, setChannel] = useState("general");
  var [messages, setMessages] = useState([]);
  var [reads, setReads] = useState({});         // { channel: ISO timestamp last read }
  var [loaded, setLoaded] = useState(false);
  var [loadErr, setLoadErr] = useState("");
  var [input, setInput] = useState("");
  var ref = useRef(null);
  var loadedRef = useRef(false);   // true once the first load is in; only messages after that animate
  var animRef = useRef({});        // ids of bubbles that should spring in when they first appear
  var myEid = user.eid != null ? Number(user.eid) : null;
  function isMine(r) { return myEid != null ? Number(r.sender_eid) === myEid : r.sender_name === user.name; }
  function pickChannel(ch) { animRef.current = {}; setChannel(ch); }

  // live = arrived over the realtime channel (those bubbles animate in).
  // A message I just sent already shows as a pending bubble; when the saved
  // row comes back (from the insert or from realtime, whichever is first) it
  // takes that bubble's place instead of adding a second one.
  function addMessages(rows, live) {
    setMessages(function(prev){
      var seen = {};
      prev.forEach(function(m){ seen[m.id] = true; });
      var next = null;
      rows.forEach(function(r){
        if (seen[r.id]) return;
        seen[r.id] = true;
        if (!next) next = prev.slice();
        var ti = -1;
        if (isMine(r)) { for (var i = 0; i < next.length; i++) { if (next[i]._tmp && next[i].channel === r.channel && next[i].body === r.body) { ti = i; break; } } }
        if (ti >= 0) { next[ti] = Object.assign({}, r, { _k: next[ti].id }); return; }
        if (live && loadedRef.current) animRef.current[r.id] = true;
        next.push(r);
      });
      if (!next) return prev;
      return next.sort(function(a,b){ return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0; });
    });
  }

  // Initial load + live subscription
  useEffect(function(){
    if (!user.property_id) return;
    var cancelled = false;
    supabase.from("chat_messages").select("*")
      .eq("property_id", user.property_id)
      .order("created_at", { ascending:false }).limit(500)
      .then(function(res){
        if (cancelled) return;
        if (res.error) { console.error("load chat failed:", res.error); setLoadErr(res.error.message); }
        else addMessages(res.data || []);
        loadedRef.current = true;
        setLoaded(true);
      });
    supabase.from("chat_reads").select("*").eq("user_id", user.id).then(function(res){
      if (cancelled || !res.data) return;
      var r = {};
      res.data.forEach(function(row){ r[row.channel] = row.last_read_at; });
      setReads(r);
    });
    var sub = supabase.channel("chat-" + user.property_id)
      .on("postgres_changes", { event:"INSERT", schema:"public", table:"chat_messages", filter:"property_id=eq." + user.property_id },
        function(payload){ if (payload && payload.new) addMessages([payload.new], true); })
      .subscribe();
    return function(){ cancelled = true; supabase.removeChannel(sub); };
  }, [user.property_id, user.id]);

  var activeMsgs = messages.filter(function(m){ return m.channel === channel; });

  // Mark the open channel as read whenever it's opened or gets a new message
  var lastActiveTs = activeMsgs.length ? activeMsgs[activeMsgs.length-1].created_at : null;
  useEffect(function(){
    if (!loaded) return;
    var now = new Date().toISOString();
    setReads(function(p){ var n = {...p}; n[channel] = now; return n; });
    supabase.from("chat_reads").upsert({ user_id:user.id, channel:channel, last_read_at:now }, { onConflict:"user_id,channel" })
      .then(function(res){ if (res.error) console.error("chat read save failed:", res.error); });
  }, [channel, lastActiveTs, loaded]);

  // Keep the newest message in view by scrolling the message list itself.
  // (scrollIntoView also scrolled the whole page, which pushed the chat up
  // under the header on phones.) Jump on open or channel change, glide for
  // a new message.
  var listRef = useRef(null);
  // Phones: size the chat to the space between its top edge and the floating tab bar,
  // so the typing bar never ends up hidden behind the tab bar.
  var wrapRef = useRef(null);
  useEffect(function(){
    function fit() {
      var wrap = wrapRef.current; if (!wrap) return;
      var nav = document.querySelector(".mobile-bottom");
      if (!nav || window.innerWidth > 680 || getComputedStyle(nav).display === "none") { wrap.style.removeProperty("height"); return; }
      var vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      var bottom = Math.min(nav.getBoundingClientRect().top, vh) - 8;
      var h = Math.max(260, Math.floor(bottom - wrap.getBoundingClientRect().top));
      wrap.style.setProperty("height", h + "px", "important");
    }
    fit();
    var t = setTimeout(fit, 300);
    window.addEventListener("resize", fit);
    if (window.visualViewport) window.visualViewport.addEventListener("resize", fit);
    return function(){ clearTimeout(t); window.removeEventListener("resize", fit); if (window.visualViewport) window.visualViewport.removeEventListener("resize", fit); };
  }, []);
  var lastChanRef = useRef(null);
  useEffect(function(){
    var el = listRef.current;
    if (!el) return;
    var glide = lastChanRef.current === channel;
    lastChanRef.current = channel;
    if (glide && el.scrollTo) el.scrollTo({ top:el.scrollHeight, behavior:"smooth" });
    else el.scrollTop = el.scrollHeight;
  }, [channel, activeMsgs.length]);

  function unreadIn(ch) {
    if (ch === channel) return 0;
    var last = reads[ch] ? Date.parse(reads[ch]) : 0;
    return messages.filter(function(m){ return m.channel === ch && Date.parse(m.created_at) > last && Number(m.sender_eid) !== myEid; }).length;
  }

  async function send() {
    var text = sanitize(input.trim());
    if (!text) return;
    var row = { property_id:user.property_id, channel:channel, sender_eid:myEid, sender_name:user.name, body:text.slice(0, 2000) };
    if (channel !== "general") {
      var parts = channel.split(":");
      row.dm_a = Number(parts[1]); row.dm_b = Number(parts[2]);
    }
    // Show the bubble straight away (slightly dimmed) so sending feels instant,
    // then swap in the saved message. If saving fails, take it back out and
    // put the text back in the box.
    var nowIso = new Date().toISOString();
    var lastTs = messages.length ? messages[messages.length-1].created_at : "";
    var tmpId = "tmp-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    var tmp = Object.assign({}, row, { id:tmpId, _tmp:true, created_at: nowIso > lastTs ? nowIso : lastTs });
    animRef.current[tmpId] = true;
    setMessages(function(prev){ return prev.concat([tmp]); });
    setInput("");
    var res = await supabase.from("chat_messages").insert(row).select().single();
    if (res.error || !res.data) {
      console.error("chat send failed:", res.error);
      setMessages(function(prev){ return prev.filter(function(m){ return m.id !== tmpId; }); });
      setInput(function(cur){ return cur ? cur : text; });
      showChatErr(res.error ? res.error.message : "Message didn't send");
      return;
    }
    addMessages([res.data]);
  }
  var [sendErr, setSendErr] = useState("");
  function showChatErr(msg) { setSendErr(msg); setTimeout(function(){ setSendErr(""); }, 5000); }

  var people = emps.filter(function(e){ return Number(e.id) !== myEid; })
    .slice().sort(function(a,b){ return String(a.name).localeCompare(String(b.name)); });
  function personColor(eid) { var e = emps.find(function(x){ return Number(x.id) === Number(eid); }); return (e && e.color) || avatarBg(eid == null ? "a" : eid); }

  var chanLabel = "#team-general";
  var chanSub = emps.length + " members";
  if (channel !== "general") {
    var p = channel.split(":");
    var otherId = Number(p[1]) === myEid ? Number(p[2]) : Number(p[1]);
    var other = emps.find(function(e){ return Number(e.id) === otherId; });
    chanLabel = other ? other.name : "Direct message";
    chanSub = "Private — only you two can see this";
  }

  return (
    <div className="chat-wrap" ref={wrapRef} style={{ display:"flex", height:"min(560px, calc(100vh - 170px))", minHeight:380, ...CARD, padding:0, overflow:"hidden" }}>
      {/* Sidebar (a row of chips on phones) */}
      <div className="chat-side" style={{ width:170, borderRight:"1px solid "+T.border, display:"flex", flexDirection:"column", background:T.bg, flexShrink:0 }}>
        <div className="chat-side-h" style={{ padding:"10px 12px", borderBottom:"1px solid "+T.border }}>
          <div style={{ fontSize:10, fontWeight:700, color:T.faint, textTransform:"uppercase", letterSpacing:"0.05em" }}>Messages</div>
        </div>
        {(function(){
          var on = channel === "general"; var u = unreadIn("general");
          return (
            <button className={"chat-ch" + (on ? " on" : "")} onClick={function(){ pickChannel("general"); }} style={{ padding:"8px 12px", background:on?T.accentL:"transparent", border:"none", textAlign:"left", cursor:"pointer", display:"flex", alignItems:"center", gap:7, borderLeft:"2px solid "+(on?T.accent:"transparent"), fontFamily:"inherit" }}>
              <Icon name="message" size={14} />
              <span style={{ fontSize:12, fontWeight:on||u>0?700:400, color:on?T.accent:T.text, flex:1 }}>team-general</span>
              {u > 0 && <span style={{ background:T.danger, color:"white", borderRadius:20, fontSize:9, fontWeight:700, padding:"1px 5px" }}>{u}</span>}
            </button>
          );
        })()}
        <div className="chat-side-h" style={{ padding:"10px 12px 4px", fontSize:10, fontWeight:700, color:T.faint, textTransform:"uppercase", letterSpacing:"0.05em" }}>Direct</div>
        <div className="chat-people" style={{ flex:1, overflowY:"auto" }}>
          {myEid == null && <div className="chat-side-h" style={{ padding:"4px 12px", fontSize:11, color:T.faint, lineHeight:1.5 }}>Your login isn't linked to an employee, so direct messages are off.</div>}
          {myEid != null && people.map(function(e){
            var ch = chatDmKey(myEid, e.id);
            var on = channel === ch; var u = unreadIn(ch);
            return (
              <button key={e.id} className={"chat-ch" + (on ? " on" : "")} onClick={function(){ pickChannel(ch); }} style={{ width:"100%", padding:"7px 12px", background:on?T.accentL:"transparent", border:"none", textAlign:"left", cursor:"pointer", display:"flex", alignItems:"center", gap:7, borderLeft:"2px solid "+(on?T.accent:"transparent"), fontFamily:"inherit" }}>
                <div style={{ width:22, height:22, borderRadius:"50%", background:personColor(e.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:9, fontWeight:700, color:"white", flexShrink:0 }}>{initials(e.name||"?")}</div>
                <span style={{ fontSize:12, fontWeight:on||u>0?700:400, color:on?T.accent:T.text, flex:1, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{e.name}</span>
                {u > 0 && <span style={{ background:T.danger, color:"white", borderRadius:20, fontSize:9, fontWeight:700, padding:"1px 5px", flexShrink:0 }}>{u}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* Conversation */}
      <div style={{ flex:1, display:"flex", flexDirection:"column", minWidth:0 }}>
        <div className="chat-head" style={{ padding:"11px 14px", borderBottom:"1px solid "+T.border, display:"flex", alignItems:"center", gap:8 }}>
          <div className="chat-head-ico" style={{ width:26, height:26, borderRadius:8, background:"linear-gradient(135deg,#10B981,#059669)", display:"flex", alignItems:"center", justifyContent:"center", color:"white" }}><Icon name="message" size={14} /></div>
          <div style={{ minWidth:0 }}><div style={{ fontWeight:700, fontSize:13 }}>{chanLabel}</div><div style={{ color:T.faint, fontSize:10 }}>{chanSub}</div></div>
        </div>
        <div className="chat-list" ref={listRef} style={{ flex:1, overflowY:"auto", padding:13, display:"flex", flexDirection:"column", gap:2, background:T.bg }}>
          {!loaded && <div style={{ textAlign:"center", color:T.faint, fontSize:13, marginTop:40 }}>Loading messages…</div>}
          {loaded && loadErr && <div style={{ textAlign:"center", color:T.danger, fontSize:12, marginTop:40, lineHeight:1.6 }}>Couldn't load chat: {loadErr}</div>}
          {loaded && !loadErr && activeMsgs.length === 0 && (
            <div style={{ textAlign:"center", color:T.faint, fontSize:13, marginTop:40 }}>
              {channel === "general" ? "No messages yet" : "Start a conversation with " + chanLabel}
            </div>
          )}
          {activeMsgs.map(function(m, i){
            var ts = new Date(m.created_at).getTime();
            var isMe = myEid != null ? Number(m.sender_eid) === myEid : m.sender_name === user.name;
            var prev = activeMsgs[i-1];
            var prevSame = prev && prev.sender_eid === m.sender_eid && ts - new Date(prev.created_at).getTime() < 120000;
            var mk = m._k || m.id;
            var popIn = !!animRef.current[mk];
            return (
              <div key={mk} className={popIn ? (isMe ? "chat-in-me" : "chat-in-them") : undefined} onAnimationEnd={function(){ delete animRef.current[mk]; }} style={{ display:"flex", gap:8, marginTop:prevSame?2:12, alignItems:"flex-end", flexDirection:isMe?"row-reverse":"row" }}>
                <div style={{ width:24, height:24, borderRadius:"50%", background:personColor(m.sender_eid), display:"flex", alignItems:"center", justifyContent:"center", fontSize:9, fontWeight:700, color:"white", flexShrink:0, visibility:prevSame?"hidden":"visible" }}>{initials(m.sender_name||"?")}</div>
                <div className="chat-col" style={{ display:"flex", flexDirection:"column", alignItems:isMe?"flex-end":"flex-start", maxWidth:"72%" }}>
                  {!prevSame && <div className="chat-meta" style={{ fontSize:10, color:T.faint, marginBottom:3 }}>{isMe?"You":m.sender_name} · {fmtAgo(ts)}</div>}
                  <div className={"chat-bub " + (isMe ? "me" : "them")} style={{ padding:"8px 12px", borderRadius:isMe?"13px 13px 4px 13px":"13px 13px 13px 4px", background:isMe?T.accent:T.surface, color:isMe?"white":T.text, fontSize:13, lineHeight:1.5, border:isMe?"none":"1px solid "+T.border, wordBreak:"break-word", whiteSpace:"pre-wrap", opacity:m._tmp?0.7:1, transition:"opacity .25s ease" }}>{m.body}</div>
                </div>
              </div>
            );
          })}
          <div ref={ref} />
        </div>
        {sendErr && <div style={{ padding:"6px 14px", fontSize:12, color:T.danger, background:T.dangerL }}>Couldn't send: {sendErr}</div>}
        <div className="chat-inrow" style={{ padding:"10px 14px", borderTop:"1px solid "+T.border, display:"flex", gap:7, background:T.surface }}>
          <input className="chat-input" aria-label="Message" value={input} maxLength={2000} onChange={function(e){ setInput(e.target.value); }} onKeyDown={function(e){ if (e.key==="Enter") send(); }} placeholder={channel==="general" ? "Message the team..." : "Message "+chanLabel+"..."} style={{ ...INP, fontSize:13 }} />
          <button className="chat-send" aria-label="Send message" onClick={send} disabled={!input.trim()} style={{ ...BTN, background:"#10B981", width:36, height:36, padding:0, display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0, opacity:input.trim()?1:0.5 }}>&#8593;</button>
        </div>
      </div>
    </div>
  );
}


// ── ShyftRota Logo Mark ───────────────────────────────
function LogoMark({ size }) {
  var s = size || 32;
  var r = Math.round(s * 0.22);
  var src = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCABgAGADASIAAhEBAxEB/8QAGwABAQACAwEAAAAAAAAAAAAAAAcBCAQGCQX/xAA/EAAABQMCAgQJCQkBAAAAAAAAAQIDBAUGEQcSCCETMUFRFBgiVWFxgZGVFTI4Qld1lLHTCRYXJDM3cqGytP/EABoBAQEAAgMAAAAAAAAAAAAAAAABAgUDBAb/xAAnEQEAAQMCBQMFAAAAAAAAAAAAAQMREgIEEyFRkaEFQWGBsdHw8f/aAAwDAQACEQMRAD8A01AABQZGAAAAAUAAAAAAAAAAAABH1KJTYE5t1UyuwqYaDIkpfbdUa/SWxJ/7Ga3TafBZbXDr8KpqWoyUhhp1JoLHWe9JEPq6YWFcOo1zfu9bLMd2f4OuRtefJpOxJkR8z7fKLkKj4pOsnm2kfE0DDGcr5fTl+HNxdGGOEX687/e3hBAF78UnWPzbSPiaBG7xtus2jcs63LghKhVOC50b7KlErB4IyMjLkZGRkZGXIyMhm4XyAAXaJwo6wSorUlmm0k23UJWg/lNvqMsl+YCEgL14pWsnmuk/E2xK9SrHr+nt0OW3cjLDNQbaQ6pLLxOp2rLKfKLkA6yAACgAAI2G/Z/f37P7nlfm2LXxU8Q956V6kRrbt+mUKTEdpjUtS5rLql71LcSZZStJYwguzvEL4DHZTev8ZMVphwnKbJQ6brpo2I8kzUksHuVyIscuszzyGzXEDw3xdWr3Yud673qQpqA3D6BEAniMkrWrduNaevf1Y7AEA8dHU/zFaf4Z/wDVEFv+7KzfF31C6a+8h2oz3CW6baNqEkSSSlKS7EkkiIvV2jbXxH4H2kSfg6f1RrFrlYrem2p1Vs1qpqqaIBMmUlTJNGve0hz5pGeMbsdfYA6V3+oen2sd8VTTnh/Xd1Fjw5M2FGhJbblpUps96m0HkkmR9Sj7eseYPf6h6majWGnUvRMrOXVDpaZsaGo5JMdLs6M23Pm5LOduOvtAlL+E/X+7tWb6qdCuCl0SJHiUxUtC4TTiVmsnW0YPctRYws+zuGv3Hn9ISb93RP8AgxsvoPoRS9DbjqF0zb6anMy4JwTTIiJipQanELI9xuKyfkYx6Rq5xvynpXEBU1upjbChxSYWw/0iXWzbylecFgzI+rn6DMjEvF7Ljqtlbkh4AAoAAAjm0Sq1Oh1Viq0aoSqfPjq3MyYzptuNn1clFzLlkh3T+Nmrf2jXN+PWORw22zZ13asU6iXzUCh0l1txWDfJkn3STlDRufVzz7jPGC5mNyvFz4dfN0f4+9+qA6DwF37ed33Zcsa6LnqtYZjwGlsomSDcJCjcMjMs9R4ES42vpLXR/jE/8rQ3c0v090m02nTJtnnDgvzGktPqXVlPbkkeSLC1njn3DR/jQfYk8R9zPxnmn2lJibVtrJST/lmu0uQIjnf6h6UcSVfrNs8MEus0CpSabUWI8AmpMde1aCU40lWD9JGZe0ea/f6h6FcWNTpz/CfUY7FQhuvdBTsNofQpR4eZzyI8gsoRpfc963ZbjlQu25apV21SdsREt81pbJJYUoi7DMzMvYIRf9TRWLyqlQa/pOPmls89aEkSUn7kkK4q4qLQdIWfkyoxlv8AgBMsIS4XSG8ssKM09ZGRqUZ+oQYarY6dVStUrao97R+9nqvXKlOhstvsqcxNoym3Wf7PgAAG1eWAAAQGfYXuGABWfYXuGAAEBn2F7hgAUFde03oKNOTrBS3/AAxMHwvwnpC6Iz27tu3HV9Xvz7hIhyTnzjglAObJOIR7iY6VXR579ucDr16VSpjhqtae7YbDdbehGvjUs7xaPierjAADsNeAAAgAACgAAAAAAAAAAAAD/9k=";
  return (
    <img src={src} width={s} height={s} alt="SR"
      style={{ borderRadius:r, display:"block", flexShrink:0, objectFit:"cover" }} />
  );
}

// Sits at the top of a beta feature's page so people know it's new.
function BetaBanner({ name }) {
  return (
    <div role="note" style={{ display:"flex", gap:10, alignItems:"flex-start", padding:"12px 14px", marginBottom:16, border:"1px solid "+T.warning, background:T.warningL, borderRadius:8 }}>
      <span className="mono" style={{ fontSize:10, fontWeight:600, color:T.warning, border:"1px solid "+T.warning, borderRadius:4, padding:"1px 5px", flexShrink:0, marginTop:1 }}>BETA</span>
      <div style={{ flex:1, fontSize:13, lineHeight:1.5, color:T.text }}>{name} is new. If something looks wrong or you have an idea, <a href={"mailto:hello@shyftrota.com?subject=" + encodeURIComponent(name + " beta feedback")} style={{ color:T.accent, fontWeight:600 }}>tell us</a>.</div>
    </div>
  );
}

// ── Welcome / Auth ────────────────────────────────────
function Welcome({ onLogin, onSignup, accounts, authError }) {
 var [layoutPick, setLayoutPick] = useState("grid");
 var [mode, setMode] = useState(recoveryLinkError ? "login" : "home");
 var [email, setEmail] = useState("");
 var [pw, setPw] = useState("");
 var [name, setName] = useState("");
 var [ind, setInd] = useState("general");
  var [payrollPick, setPayrollPick] = useState("paychex");
  var [rooms, setRooms] = useState("");
 var [err, setErr] = useState("");

 var [loggingIn, setLoggingIn] = useState(false);
 var [forgot, setForgot] = useState(!!recoveryLinkError);

 async function doLogin() {
  var emailClean = email.toLowerCase().trim();
  if (!emailClean || !pw) { setErr("Email and password required."); return; }
  if (!checkRateLimit(emailClean)) {
   var mins = getRateLimitMinutes(emailClean);
   setErr("Account temporarily locked. Try again in " + mins + " minute" + (mins===1?"":"s") + ".");
   writeAudit("LOGIN_BLOCKED", emailClean, "system");
   return;
  }
  setLoggingIn(true);
  var { data, error } = await supabase.auth.signInWithPassword({ email: emailClean, password: pw });
  setLoggingIn(false);
  if (!error && data.user) {
    // Real session is now live — App's onAuthStateChange listener picks this up
    // and loads the matching profile automatically, so no local state to set here.
    writeAudit("LOGIN_SUCCESS", emailClean, data.user.id);
  } else {
    var attempts = getLoginAttempts(emailClean);
    var warn = attempts >= 4 ? " (" + (LOCKOUT_THRESHOLDS[0].after - attempts) + " attempt" + (LOCKOUT_THRESHOLDS[0].after - attempts===1?"":"s") + " left before lockout)" : "";
    setErr("Invalid email or password." + warn);
    writeAudit("LOGIN_FAILED", emailClean, "system");
  }
 }
 function doSignup() {
 if (!name.trim() || !email.trim() || !pw.trim()) { setErr("All fields required."); return; }
 saveLayout(layoutPick);
 var pwErr = validatePassword(pw);
 if (pwErr) { setErr(pwErr); return; }
 if (accounts.find(function(a){return a.email.toLowerCase()===email.toLowerCase().trim();})) { setErr("Email already in use."); return; }
 var roomNum = null;
 if (ind === "hospitality") {
  if (!String(rooms).trim()) { setErr("Enter how many rooms this property has — it sets your staffing baseline."); return; }
  roomNum = Number(rooms);
  if (isNaN(roomNum) || roomNum < 1) { setErr("Room count must be a number of 1 or more."); return; }
 }
 onSignup({ name:name, email:email, pw:pw, industry:ind, payroll:payrollPick, rooms:roomNum });
 }

 if (mode === "login") return (
 <div style={{ minHeight:"100vh", background:"linear-gradient(135deg,var(--xF8F6F3),var(--xEDE8E0))", display:"flex", alignItems:"center", justifyContent:"center", fontFamily:"var(--font-ui)", padding:20 }}>
 <div style={{ width:"100%", maxWidth:400 }}>
 <button onClick={function(){setMode("home");setErr("");}} style={{ ...GBTN, marginBottom:20, fontSize:12 }}>&#8592; Back</button>
 <div style={{ ...CARD, padding:28 }}>
 {forgot ? <ForgotPassword initialEmail={email} expired={!!recoveryLinkError} onBack={function(){ setForgot(false); }} /> : (<>
 <div style={{ textAlign:"center", marginBottom:22 }}>
 <div style={{ fontFamily:"var(--font-ui)", fontWeight:800, fontSize:22, color:T.text }}>Welcome back</div>
 <div style={{ color:T.muted, fontSize:13, marginTop:4 }}>Sign in to ShyftRota</div>
 </div>
 <div style={{ marginBottom:13 }}><label style={LBL}>Email</label><input value={email} onChange={function(e){setEmail(e.target.value);setErr("");}} placeholder="you@company.com" style={INP} /></div>
 <div style={{ marginBottom:18 }}><label style={LBL}>Password</label><input type="password" value={pw} onChange={function(e){setPw(e.target.value);setErr("");}} onKeyDown={function(e){if(e.key==="Enter")doLogin();}} placeholder="password" style={INP} /></div>
 {authError && <div style={{ background:"var(--xFEF3C7)", border:"1px solid var(--xFCD34D)", borderRadius:8, padding:"9px 12px", color:"var(--x92400E)", fontSize:12, marginBottom:13 }}><b>Signed in, but couldn't load your account:</b> {authError}</div>}
 {err && <div style={{ background:T.dangerL, border:"1px solid var(--xFCA5A5)", borderRadius:8, padding:"9px 12px", color:"var(--x991B1B)", fontSize:13, marginBottom:13 }}>{err}</div>}
 <button onClick={doLogin} disabled={loggingIn} style={{ ...BTN, width:"100%", padding:"11px", fontSize:14, opacity:loggingIn?0.6:1, cursor:loggingIn?"default":"pointer" }}>{loggingIn ? "Signing in..." : "Sign in"}</button>
 <div style={{ textAlign:"center", marginTop:16 }}>
  <button onClick={function(){ setForgot(true); setErr(""); }} style={{ background:"none", border:"none", padding:0, color:T.muted, fontSize:13, cursor:"pointer", fontFamily:"inherit", textDecoration:"underline", textUnderlineOffset:3 }}>Forgot password?</button>
 </div>
 </>)}
 </div>
 </div>
 </div>
 );

 // UNREACHABLE. Nothing sets mode to "signup" any more: the landing CTA now
 // points at the pilot form on shyftrota.com, and new workspaces are created
 // by the operator through /provision.html -> api/provision-property.js.
 // This form never created a real account (see handleSignup below). Kept only
 // so the markup is here if self-serve signup is wired up properly later.
 if (mode === "signup") return (
 <div style={{ minHeight:"100vh", background:"linear-gradient(135deg,var(--xF8F6F3),var(--xEDE8E0))", display:"flex", alignItems:"center", justifyContent:"center", fontFamily:"var(--font-ui)", padding:20 }}>
 <div style={{ width:"100%", maxWidth:440 }}>
 <button onClick={function(){setMode("home");setErr("");}} style={{ ...GBTN, marginBottom:20, fontSize:12 }}>&#8592; Back</button>
 <div style={{ ...CARD, padding:28 }}>
 <div style={{ textAlign:"center", marginBottom:22 }}>
 <div style={{ fontFamily:"var(--font-ui)", fontWeight:800, fontSize:22, color:T.text }}>Create your workspace</div>
 <div style={{ color:T.muted, fontSize:13, marginTop:4 }}>Set up ShyftRota for your team</div>
 </div>
 <div style={{ marginBottom:13 }}><label style={LBL}>Your name</label><input value={name} onChange={function(e){setName(e.target.value);setErr("");}} placeholder="Your full name" style={INP} /></div>
 <div style={{ marginBottom:13 }}><label style={LBL}>Work email</label><input value={email} onChange={function(e){setEmail(e.target.value);setErr("");}} placeholder="you@company.com" style={INP} /></div>
<div style={{ marginBottom:13 }}>
<label style={LBL}>Password</label>
<input type="password" value={pw} onChange={function(e){setPw(e.target.value);setErr("");}} placeholder="Min 8 + uppercase + number + symbol" style={INP} />
{pw.length > 0 && (function(){
  var checks = [pw.length>=8, /[A-Z]/.test(pw), /[a-z]/.test(pw), /[0-9]/.test(pw), /[^A-Za-z0-9]/.test(pw)];
  var score = checks.filter(Boolean).length;
  var clrs = [T.danger,"#F97316",T.warning,"#84CC16",T.success];
  var lbls = ["Very weak","Weak","Fair","Good","Strong"];
  return (
    <div style={{ marginTop:6 }}>
      <div style={{ display:"flex", gap:3, marginBottom:3 }}>
        {[0,1,2,3,4].map(function(i){ return <div key={i} style={{ flex:1, height:3, borderRadius:2, background:i<score?clrs[score-1]:T.border }} />; })}
      </div>
      <div style={{ fontSize:11, color:clrs[score-1]||T.faint, fontWeight:600 }}>{lbls[score-1]||""}</div>
    </div>
  );
})()}
</div>
 <div style={{ marginBottom:18 }}>
 <label style={LBL}>Industry</label>
 <div style={{ display:"grid", gridTemplateColumns:"repeat(3,1fr)", gap:8 }}>
 {Object.keys(INDUSTRIES).map(function(k){
 var v = INDUSTRIES[k];
 return (
 <button key={k} onClick={function(){setInd(k);}} style={{ padding:"10px 8px", borderRadius:9, border:"2px solid "+(ind===k?T.accent:T.border), background:ind===k?T.accentL:T.surface, color:ind===k?T.accent:T.muted, cursor:"pointer", fontSize:12, fontWeight:ind===k?600:400, fontFamily:"inherit", textAlign:"center" }}>
 {v.label}
 </button>
 );
 })}
 </div>
 </div>
 {err && <div style={{ background:T.dangerL, border:"1px solid var(--xFCA5A5)", borderRadius:8, padding:"9px 12px", color:"var(--x991B1B)", fontSize:13, marginBottom:13 }}>{err}</div>}
          {ind === "hospitality" && (
            <div style={{ marginBottom:16 }}>
              <label style={LBL}>Rooms at this property</label>
              <input type="number" min={1} value={rooms} onChange={function(e){setRooms(e.target.value);setErr("");}} placeholder="259" style={INP} />
              <div style={{ fontSize:11, color:T.faint, marginTop:5, lineHeight:1.5 }}>
                Sets your starting staffing levels for arrivals and departures. You can fine-tune them later under Staffing rules.
              </div>
            </div>
          )}
          <div style={{ marginBottom:16 }}>
            <label style={LBL}>Payroll provider</label>
            <select value={payrollPick} onChange={function(e){setPayrollPick(e.target.value);}} style={INP}>
              {PAYROLL_PROVIDERS.map(function(p){ return <option key={p.id} value={p.id}>{p.label}</option>; })}
            </select>
          </div>
 <div style={{ marginBottom:18 }}>
   <label style={LBL}>How do you like to see your schedule?</label>
   <LayoutPicker value={layoutPick} onChange={setLayoutPick} T={T} compact={true} />
   <div style={{ fontSize:11, color:T.faint, marginTop:6 }}>You can change this any time in Settings.</div>
 </div>
 <button onClick={doSignup} style={{ ...BTN, width:"100%", padding:"11px", fontSize:14 }}>Create workspace</button>
 </div>
 </div>
 </div>
 );

 return (
 <div style={{ minHeight:"100vh", background:"linear-gradient(135deg,var(--xF8F6F3),var(--xEDE8E0))", display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", fontFamily:"var(--font-ui)", padding:24 }}>
 <div style={{ textAlign:"center", maxWidth:540, animation:"fadeIn .5s ease" }}>
  <div style={{ marginBottom:24, display:"flex", justifyContent:"center" }}><LogoMark size={88} /></div>
 <h1 style={{ fontFamily:"var(--font-ui)", fontWeight:800, fontSize:40, color:T.text, marginBottom:12, lineHeight:1.15 }}>ShyftRota</h1>
 <p style={{ fontSize:17, color:T.muted, marginBottom:10, lineHeight:1.6 }}>Intelligent workforce scheduling for hospitality, healthcare, and beyond.</p>
 <p style={{ fontSize:14, color:T.faint, marginBottom:36 }}>AI schedules - Shift swaps - Team chat - PTO management</p>
 <div style={{ display:"flex", gap:20, justifyContent:"center", flexWrap:"wrap", marginBottom:36 }}>
 {[["calendar","Smart scheduling"],["swap","Shift swaps"],["sun","PTO management"],["message","Team chat"],["terminal","AI assistant"]].map(function(item){
 return <div key={item[1]} style={{ display:"flex", alignItems:"center", gap:6, fontSize:13, color:T.muted }}><Icon name={item[0]} size={14} />{item[1]}</div>;
 })}
 </div>
 <div style={{ display:"flex", gap:12, justifyContent:"center", flexWrap:"wrap" }}>
 <a href="https://www.shyftrota.com/#pilot" style={{ ...BTN, padding:"13px 32px", fontSize:15, textDecoration:"none", display:"inline-flex", alignItems:"center", justifyContent:"center" }}>Request a pilot</a>
 <button onClick={function(){setMode("login");}} style={{ ...GBTN, padding:"13px 32px", fontSize:15 }}>Sign in</button>
 </div>
 </div>
 </div>
 );
}



function App() {
 var [moreOpen, setMoreOpen] = useState(false);
 var [accounts, setAccounts] = useState(function(){
   // Logins live in Supabase Auth. This local list is only a leftover index
   // used for "has a login" badges — strip any passwords older versions saved
   // into this browser, and drop the old demo accounts.
   var stored = ld("sr_acc", []);
   var cleaned = (Array.isArray(stored) ? stored : []).filter(function(a){ return a && !/@shyftrota\.com$/i.test(a.email||""); })
     .map(function(a){ var c = {...a}; delete c.pw; return c; });
   try { localStorage.setItem("sr_acc", JSON.stringify(cleaned)); } catch(e) {}
   return cleaned;
 });
 var [user, setUser] = useState(null);
 var [authLoading, setAuthLoading] = useState(true);
 var [authError, setAuthError] = useState(null);
 // "recovery" = arrived from a reset-password email; "temporary" = must replace
 // the temporary password a manager set. Either way they pick a new one first.
 var [pwGate, setPwGate] = useState(openedFromRecoveryLink ? "recovery" : null);
 var [changePwOpen, setChangePwOpen] = useState(false);
 var [resetHash, setResetHash] = useState(resetTokenHash);

 // Load the profile row (name/role/employee link) that matches a Supabase Auth session.
 function loadProfile(authUser) {
  if (authUser.user_metadata && authUser.user_metadata.must_change_password) setPwGate(function(g){ return g || "temporary"; });
  supabase.from("profiles").select("*").eq("id", authUser.id).single().then(function(res){
   if (res.data) {
    setAuthError(null);
    setUser({
     id: authUser.id,
     name: res.data.name,
     email: authUser.email,
     role: res.data.role,
     eid: res.data.employee_id,
     property_id: res.data.property_id,
    });
    refreshPush({ id:authUser.id, eid:res.data.employee_id, property_id:res.data.property_id });
   } else {
    // Authenticated with Supabase but couldn't load the matching profile row —
    // surface exactly why instead of silently bouncing back to the login screen.
    console.error("loadProfile failed:", res.error);
    setAuthError(res.error ? (res.error.message || JSON.stringify(res.error)) : "No profile found for this account.");
    setUser(null);
   }
   setAuthLoading(false);
  });
 }

 useEffect(function(){
  supabase.auth.getSession().then(function(res){
   var session = res.data.session;
   if (session) { loadProfile(session.user); } else { setAuthLoading(false); }
  });
  var sub = supabase.auth.onAuthStateChange(function(event, session){
   if (event === "PASSWORD_RECOVERY") setPwGate("recovery");
   if (event === "SIGNED_OUT") setPwGate(null);
   // A password/metadata change re-fires as USER_UPDATED; no need to reload everything
   if (event === "USER_UPDATED" || event === "TOKEN_REFRESHED") return;
   if (session) { loadProfile(session.user); }
   else { setUser(null); setAuthLoading(false); }
  });
  return function(){ sub.data.subscription.unsubscribe(); };
 }, []);
 var [industry, setIndustry] = useState(function(){ return ld("sr_ind", "general"); });
  var [depts,      setDepts]      = useState([]);
  var [deptFilter, setDeptFilter] = useState("all");
  var [payroll,    setPayroll]    = useState(function(){ return ld("sr_payroll", "paychex"); });
  var [timeClockOn, setTimeClockOn] = useState(true); // per property; off = they clock in with their payroll system
  var [betaProgram, setBetaProgram] = useState(false);   // per property; only ShyftRota turns it on
  var [betaFeatures, setBetaFeatures] = useState({});    // { featureId: true } switched on by a manager
  var [betaAudience, setBetaAudience] = useState("managers"); // "managers" or "everyone"
  var [emps, setEmps] = useState([]);

  // Pull the real roster, departments, and shift definitions from Supabase
  // as soon as we know which property this user belongs to.
  useEffect(function(){
   if (!user || !user.property_id) return;
   supabase.from("properties").select("*").eq("id", user.property_id).single().then(function(res){
    if (res.data) {
     setTimeClockOn(res.data.time_clock !== false);
     setBetaProgram(res.data.beta_program === true);
     setBetaFeatures(res.data.beta_features || {});
     setBetaAudience(res.data.beta_audience === "everyone" ? "everyone" : "managers");
     if (!hasLocalLayout() && res.data.default_layout) { setSchedLayoutS(res.data.default_layout); if (res.data.default_layout === "timeline") setSchedView("day"); }
     var dayNameToDow = {Sun:0, Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6};
     var loadedDow = dayNameToDow[res.data.week_start];
     setWeekStartDow(typeof loadedDow === "number" ? loadedDow : 1);
     setRoomCount(res.data.room_count || null);
     setVolThresholds(res.data.vol_thresholds || (res.data.room_count ? seedThresholds(res.data.room_count) : DEFAULT_THRESHOLDS));
    } else if (res.error) { console.error("load property settings failed:", res.error); }
   });
   supabase.from("employees").select("*").eq("property_id", user.property_id).then(function(res){
    if (res.data) {
     setEmps(res.data.map(function(r){
      return { id:r.id, name:r.name, role:r.role, avail:r.avail||[], max:r.max_hours, dept:r.dept_id||"", shiftAvail:r.shift_avail||{}, color:r.color||"" };
     }));
    } else { console.error("load employees failed:", res.error); }
   });
   supabase.from("departments").select("*").eq("property_id", user.property_id).then(function(res){
    if (res.data) {
     setDepts(res.data.map(function(r){ return { id:r.id, name:r.name, color:r.color, linked:r.linked||[] }; }));
    } else { console.error("load departments failed:", res.error); }
   });
   supabase.from("shift_defs").select("*").eq("property_id", user.property_id).then(function(res){
    if (res.data) {
     var rows = res.data.slice().sort(function(x, y){ var a1 = x.sort_order == null ? 9999 : x.sort_order, b1 = y.sort_order == null ? 9999 : y.sort_order; return a1 - b1 || String(x.start_time).localeCompare(String(y.start_time)); });
     setShiftDefs(rows.map(function(r){ return { id:r.id, label:r.label, start:r.start_time, end:r.end_time, color:r.color||"Day 9-5", paidLunch:!!r.paid_lunch }; }));
    } else { console.error("load shift_defs failed:", res.error); }
   });
  }, [user && user.property_id]);
 var [sched, setSched] = useState({});
 var [swaps, setSwaps] = useState([]);
 var [ptos, setPtos] = useState([]);
 var [opens, setOpens] = useState([]); // open shifts, from the open_shifts table
 var [callins, setCallins] = useState([]);
 var [cover, setCover] = useState(null); // Find Coverage panel: { id, state, date, day, shift, picks, others, msg }
 var [timeclock, setTimeclockRaw] = useState([]); // array of punch records, always oldest -> newest
 // Everything that reads punches ("who's clocked in", hours, the employee
 // clock button) assumes the newest punch is LAST. The database returns
 // newest-first, so after a refresh the app was reading someone's oldest
 // punch as their latest one. Sorting on every update keeps it consistent,
 // including backdated admin punches and edited times.
 function setTimeclock(next) {
  setTimeclockRaw(function(prev){
   var arr = typeof next === "function" ? next(prev) : next;
   return arr.slice().sort(function(a,b){ return a.ts - b.ts; });
  });
 }
 var [overruled, setOverruled] = useState(function(){ return ld("sr_ovr", []); });
 var [shiftDefs, setShiftDefs] = useState([]);
 var [shiftDrag, setShiftDrag] = useState(null); // { from, over, x, y, ox, oy, w, h } while a shift type card is being dragged
 var shiftDragRef = useRef(null);
 // Save the shift types' order. Everything that lists shift types reads shiftDefs in this order.
 function moveShiftDef(from, to) {
  if (from === to || from < 0 || to < 0 || to >= shiftDefs.length) return;
  var next = shiftDefs.slice(); var moved = next.splice(from, 1)[0]; next.splice(to, 0, moved);
  setShiftDefs(next);
  Promise.all(next.map(function(s, i){ return supabase.from("shift_defs").update({ sort_order:i }).eq("id", s.id).eq("property_id", user.property_id); })).then(function(rs){
   if (rs.some(function(r){ return r.error; })) { console.error("shift order save failed:", rs.map(function(r){ return r.error; })); showT("Order changed here, but saving failed. Run shift-order.sql first.", "error"); }
   else showT("Shift order saved");
  });
 }
 // Track the drag on the whole window so it keeps working after the grabbed card turns into the drop gap.
 useEffect(function(){
  if (!shiftDrag) return;
  function slotAt(x, y){
   var els = document.querySelectorAll("[data-shift-slot]");
   for (var k = 0; k < els.length; k++) { var r = els[k].getBoundingClientRect(); if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return Number(els[k].getAttribute("data-shift-slot")); }
   return null;
  }
  function mv(e){ var k = slotAt(e.clientX, e.clientY); setShiftDrag(function(d){ if (!d) return d; var n = Object.assign({}, d, { x:e.clientX, y:e.clientY, over:k === null ? d.over : k }); shiftDragRef.current = n; return n; }); }
  function up(){ var d = shiftDragRef.current; shiftDragRef.current = null; setShiftDrag(null); if (d) moveShiftDef(d.from, d.over); }
  function cancel(){ shiftDragRef.current = null; setShiftDrag(null); }
  function key(e){ if (e.key === "Escape") cancel(); }
  window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", cancel); window.addEventListener("keydown", key);
  return function(){ window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cancel); window.removeEventListener("keydown", key); };
 }, [shiftDrag ? 1 : 0]);
 var [weekOff, setWeekOff] = useState(0);
 var [publishMap, setPublishMap] = useState({});   // { "2026-09-14": {publishedAt, editedSince} }
 var [publishBusy, setPublishBusy] = useState(false);
 var [emailBusy, setEmailBusy] = useState(false);
 var [reqView, setReqView] = useState("current");      // "current" | "history"
 var [histEmp, setHistEmp] = useState("");             // employee filter in history
 var [dailyVol, setDailyVol] = useState({});           // { "2026-09-14": {arrivals, departures, occupancy} }
 var [volOpen, setVolOpen] = useState(false);
 var [tplOpen, setTplOpen] = useState(false);      // Templates panel on the Schedule tab
 var [templates, setTemplates] = useState(null);   // null = not loaded yet
 var [tplName, setTplName] = useState("");
 var [tplConfirm, setTplConfirm] = useState(null); // key of a "replace this week?" button waiting for a second tap
 var [roomCount, setRoomCount] = useState(null);
 var [volThresholds, setVolThresholds] = useState(DEFAULT_THRESHOLDS);
 var [weekStartDow, setWeekStartDow] = useState(1); // 0=Sun, 1=Mon — this property's first day of week
 APP_WEEK_START_DOW = weekStartDow; // keep the module-level date-math functions in sync every render

 // Load swaps, PTO, call-ins, and time clock history — these aren't week-scoped
 // like the schedule, so we load a reasonable recent window once per session.
 useEffect(function(){
  if (!user || !user.property_id) return;
  supabase.from("swap_requests").select("*").eq("property_id", user.property_id).order("created_at",{ascending:false}).then(function(res){
   if (res.data) {
    setSwaps(res.data.map(function(r){
     var fromEmp = emps.find(function(e){return e.id===r.from_employee_id;});
     var toEmp = emps.find(function(e){return e.id===r.to_employee_id;});
     return { id:r.id, fromId:r.from_employee_id, from:fromEmp?fromEmp.name:"", toId:r.to_employee_id, to:toEmp?toEmp.name:"", workDate:r.work_date, day:DAYS[(function(){var d=new Date(r.work_date+"T00:00:00");var wd=d.getDay();return wd===0?6:wd-1;})()], shift:r.shift_id, myShift:r.shift_id, reason:r.reason||"", status:(r.status==="denied"?"rejected":r.status) };
    }));
   } else { console.error("load swaps failed:", res.error); }
  });
  supabase.from("pto_requests").select("*").eq("property_id", user.property_id).order("created_at",{ascending:false}).then(function(res){
   if (res.data) {
    setPtos(res.data.map(function(r){
     var emp = emps.find(function(e){return e.id===r.employee_id;});
     return { id:r.id, eid:r.employee_id, ename:emp?emp.name:"", type:r.pto_type, startDate:r.start_date, endDate:r.end_date, note:r.reason||"", status:(r.status==="denied"?"rejected":r.status) };
    }));
   } else { console.error("load PTO failed:", res.error); }
  });
  supabase.from("callins").select("*").eq("property_id", user.property_id).order("created_at",{ascending:false}).then(function(res){
   if (res.data) {
    setCallins(res.data.map(function(r){
     var emp = emps.find(function(e){return e.id===r.employee_id;});
     return { id:r.id, eid:r.employee_id, ename:emp?emp.name:"", type:r.reason_type, note:r.note||"", ts:new Date(r.created_at).getTime(), status:r.status||"pending", workDate:r.work_date||isoDate(new Date(r.created_at)) };
    }));
   } else { console.error("load call-ins failed:", res.error); }
  });
  supabase.from("timeclock_punches").select("*").eq("property_id", user.property_id).order("punched_at",{ascending:false}).limit(500).then(function(res){
   if (res.data) {
    setTimeclock(res.data.map(function(r){
     var emp = emps.find(function(e){return e.id===r.employee_id;});
     return { id:r.id, eid:r.employee_id, ename:emp?emp.name:"", type:r.punch_type, ts:new Date(r.punched_at).getTime(), shift:"", overrideBy:r.is_override?"admin":null, note:r.note||"" };
    }));
   } else { console.error("load timeclock failed:", res.error); }
  });
 }, [user && user.property_id, emps.length]);

 // Live schedule: when anyone changes shifts or custom times, or the app comes
 // back to the foreground, bump liveTick so the week below loads again.
 // Bursts (bulk auto-generate) collapse into one reload. Supabase can't
 // filter DELETE events by property, so those trigger a reload unfiltered;
 // they carry only row ids, and the reload itself is scoped by property + RLS.
 var [liveTick, setLiveTick] = useState(0);
 useEffect(function(){
  if (!user || !user.property_id) return;
  var timer = null;
  function bump(){ clearTimeout(timer); timer = setTimeout(function(){ setLiveTick(function(x){ return x + 1; }); }, 400); }
  var pf = "property_id=eq." + user.property_id;
  var wasUp = false;
  var sub = supabase.channel("sched-" + user.property_id)
   .on("postgres_changes", { event:"INSERT", schema:"public", table:"schedule_entries", filter:pf }, bump)
   .on("postgres_changes", { event:"UPDATE", schema:"public", table:"schedule_entries", filter:pf }, bump)
   .on("postgres_changes", { event:"DELETE", schema:"public", table:"schedule_entries" }, bump)
   .on("postgres_changes", { event:"INSERT", schema:"public", table:"shift_overrides", filter:pf }, bump)
   .on("postgres_changes", { event:"UPDATE", schema:"public", table:"shift_overrides", filter:pf }, bump)
   .on("postgres_changes", { event:"DELETE", schema:"public", table:"shift_overrides" }, bump)
   .subscribe(function(status){
    // After a dropped connection comes back, reload once to catch anything missed.
    if (status === "SUBSCRIBED") { if (wasUp) bump(); wasUp = true; }
   });
  function onVis(){ if (document.visibilityState === "visible") bump(); }
  document.addEventListener("visibilitychange", onVis);
  return function(){ clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); supabase.removeChannel(sub); };
 }, [user && user.property_id]);

 // Load the real schedule for whichever week is currently in view.
 useEffect(function(){
  if (!user || !user.property_id) return;
  var weekStart = getWeekStart(weekOff);
  var ordered = orderedDays(); // capture together with weekStart so they can never drift apart, even if the property's week-start setting finishes loading while this request is still in flight
  var weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);
  var startStr = isoDate(weekStart);
  var endStr = isoDate(weekEnd);
  supabase.from("schedule_entries").select("*")
   .eq("property_id", user.property_id)
   .gte("work_date", startStr)
   .lte("work_date", endStr)
   .then(function(res){
    if (res.data) {
     var weekData = {};
     DAYS.forEach(function(d){ weekData[d] = {}; });
     res.data.forEach(function(row){
      var rowDate = new Date(row.work_date + "T00:00:00");
      var dayIdx = Math.round((rowDate - weekStart) / 86400000);
      var dayName = ordered[dayIdx];
      if (dayName) weekData[dayName][row.employee_id] = row.shift_id;
     });
     setSched(function(p){ var n={...p}; n[weekOff]=weekData; return n; });
    } else { console.error("load schedule failed:", res.error); }
   });
  supabase.from("shift_overrides").select("*")
   .eq("property_id", user.property_id)
   .gte("work_date", startStr)
   .lte("work_date", endStr)
   .then(function(res){
    if (res.data) {
     setShiftOverrides(function(p){
      var n = {...p};
      // Drop this week's old entries first so a removed custom time disappears on reload.
      Object.keys(n).forEach(function(k){ var dt = k.split("_")[0]; if (dt >= startStr && dt <= endStr) delete n[k]; });
      res.data.forEach(function(row){
       n[row.work_date+"_"+row.employee_id] = { start: row.start_time, end: row.end_time };
      });
      return n;
     });
    } else { console.error("load shift overrides failed:", res.error); }
   });
  supabase.from("schedule_notes").select("work_date,employee_id,note")
   .eq("property_id", user.property_id)
   .gte("work_date", startStr)
   .lte("work_date", endStr)
   .then(function(res){
    if (res.data) {
     setCellNotes(function(p){
      var n = {...p};
      Object.keys(n).forEach(function(k){ var dt = k.split("_")[0]; if (dt >= startStr && dt <= endStr) delete n[k]; });
      res.data.forEach(function(row){ n[row.work_date+"_"+row.employee_id] = row.note; });
      return n;
     });
    } else { console.error("load schedule notes failed:", res.error); }
   });
 supabase.from("schedule_publish").select("*")
   .eq("property_id", user.property_id)
   .eq("week_start", startStr)
   .maybeSingle()
   .then(function(res){
    setPublishMap(function(p){
     var n = {...p};
     if (res.data) n[startStr] = { publishedAt: res.data.published_at, editedSince: res.data.edited_since };
     else delete n[startStr];
     return n;
    });
    if (res.error) console.error("load publish state failed:", res.error);
   });
 supabase.from("daily_volume").select("*")
   .eq("property_id", user.property_id)
   .gte("work_date", startStr)
   .lte("work_date", endStr)
   .then(function(res){
    if (res.data) {
     setDailyVol(function(p){
      var n = {...p};
      res.data.forEach(function(row){
       n[row.work_date] = { arrivals:row.arrivals, departures:row.departures, occupancy:row.occupancy };
      });
      return n;
     });
    } else { console.error("load daily volume failed:", res.error); }
   });
 }, [user && user.property_id, weekOff, weekStartDow, liveTick]);
 var [tab, setTab] = useState("schedule");
 var [reqSub, setReqSub] = useState("timeoff"); // employee Requests tab: timeoff | swap | callin
 var [lang, setLangState] = useState(getLang()); // "en" | "es" (employee screens; see i18n.js)
 function changeLang(l) { setLang(l); setLangState(l); }
 var [theme, setThemeState] = useState(function(){ try { return document.documentElement.getAttribute("data-theme") || "dark"; } catch(e) { return "dark"; } });
 function applyTheme(t) { try { document.documentElement.setAttribute("data-theme", t); localStorage.setItem("sr_theme", t); } catch(e) {} setThemeState(t); }
 var [tlDay, setTlDay] = useState(null);
 var [selCell, setSelCell] = useState(null);
 var [addEmpOpen, setAddEmpOpen]= useState(false);
 var [addingEmp, setAddingEmp] = useState(false);
 var [confirmRm, setConfirmRm] = useState(null);
 var [colorPickerFor, setColorPickerFor] = useState(null);
 var [editShift, setEditShift] = useState(null); // object: {idx,id,label,start,end,color} or null
 var [addingShift, setAddingShift] = useState(false);
 var [newShift, setNewShift] = useState({ label:"", start:"09:00", end:"17:00", color:"Day 9-5", paidLunch:false });
 var [newEmp, setNewEmp] = useState({ name:"", role:"", avail:[], max:40, shiftAvail:{}, email:"", pw:"", isAdmin:false, dept:"" });
 var [swapForm, setSwapForm] = useState({ toId:"", day:DAYS[0], shift:"", reason:"" });
 var [ptoType, setPtoType] = useState(PTO_TYPES[0]);
 var [ptoDate, setPtoDate] = useState(null);
 var [ptoEnd, setPtoEnd] = useState(null);
 var [ptoNote, setPtoNote] = useState("");
 var [adminPtoOpen, setAdminPtoOpen] = useState(false);
 var [adminPto, setAdminPto] = useState({ eid:"", type:PTO_TYPES[0], start:"", end:"", note:"" });
 var [adminPtoSaving, setAdminPtoSaving] = useState(false);
 var [cancelPtoId, setCancelPtoId] = useState(null);
 var [callType, setCallType] = useState(ATTEND[0]);
 var [callNote, setCallNote] = useState("");
 var [openForm, setOpenForm] = useState({ day:DAYS[0], shift:"", role:"", note:"" });
  var [availPanel,     setAvailPanel]     = useState(null);
  var [shiftAvailEmp,  setShiftAvailEmp]  = useState(null); // emp.id being edited for shift-window avail
  var [shiftOverrides, setShiftOverrides] = useState({}); // {ISOdate_eid: {start,end}} — loaded from Supabase below
  var [editOverride,   setEditOverride]   = useState(null); // {day, eid, start, end}
  var [cellNotes,      setCellNotes]      = useState({}); // {ISOdate_eid: "La Jolla"} — free-text cell notes
  var [editNote,       setEditNote]       = useState(null); // {day, eid, empName, text}
  var [schedView,      setSchedView]      = useState(function(){ try { return (window.innerWidth < 680 || getLayout() === "timeline") ? "day" : "week"; } catch(e) { return "week"; } });
  var [schedLayout,    setSchedLayoutS]   = useState(getLayout());
  var [settingsSub,    setSettingsSub]    = useState("general");
  function setSchedLayout(v) { saveLayout(v); setSchedLayoutS(v); setSchedView(v === "timeline" ? "day" : "week"); if (user && user.property_id) supabase.from("properties").update({ default_layout:v }).eq("id", user.property_id).then(function(res){ if (res.error) console.error("save default layout failed:", res.error); }); }
 // Month layout: read the surrounding weeks too (display only; edits still go through the week in view)
 var [monthSched, setMonthSched] = useState({});
 useEffect(function(){
  if (!user || !user.property_id || schedLayout !== "month") return;
  var ws = getWeekStart(weekOff), first = new Date(ws.getFullYear(), ws.getMonth(), 1), startOff = weekOff, probe = new Date(ws);
  while (probe > first) { probe.setDate(probe.getDate() - 7); startOff--; }
  var s0 = getWeekStart(startOff), e0 = new Date(s0); e0.setDate(s0.getDate() + 41);
  var ordered = orderedDays(), cancelled = false;
  supabase.from("schedule_entries").select("employee_id,work_date,shift_id").eq("property_id", user.property_id).gte("work_date", isoDate(s0)).lte("work_date", isoDate(e0)).then(function(res){
   if (cancelled || !res.data) return;
   var out = {};
   for (var w = 0; w < 6; w++) { var o = {}; DAYS.forEach(function(d){ o[d] = {}; }); out[startOff + w] = o; }
   res.data.forEach(function(row){
    var dt = new Date(row.work_date + "T00:00:00"), idx = Math.round((dt - s0) / 86400000), wk = startOff + Math.floor(idx / 7), dn = ordered[idx % 7];
    if (out[wk] && dn) out[wk][dn][row.employee_id] = row.shift_id;
   });
   setMonthSched(out);
  });
  return function(){ cancelled = true; };
 }, [user && user.property_id, schedLayout, weekOff]);

  var [newDeptName,   setNewDeptName]   = useState("");
  var [overrideEid,    setOverrideEid]    = useState(null);
  var [overrideType,   setOverrideType]   = useState("out");
  var [overrideTime,   setOverrideTime]   = useState(function(){
  var n=new Date(); return String(n.getHours()).padStart(2,"0")+":"+String(n.getMinutes()).padStart(2,"0");
});
  var [overrideDate,   setOverrideDate]   = useState(new Date().toISOString().slice(0,10));
  var [editingPunchId, setEditingPunchId] = useState(null);
  var [editPunchTime,  setEditPunchTime]  = useState("");
  var [editPunchDate,  setEditPunchDate]  = useState("");
 var [toast, setToast] = useState(null);

 useEffect(function(){ sv("sr_acc", accounts); }, [accounts]);
 useEffect(function(){ sv("sr_ovr", overruled); }, [overruled]);
 var [ovrOpen, setOvrOpen] = useState(false);
 useEffect(function(){
  if (!selCell) return;
  function inside(t, sel){ return t && t.closest && t.closest(sel); }
  function onDown(e){ if (inside(e.target, "[data-shift-pop]") || inside(e.target, "[data-cell]")) return; setSelCell(null); }
  function onScroll(e){ if (inside(e.target, "[data-shift-pop]")) return; setSelCell(null); }
  function onResize(){ setSelCell(null); }
  function onKey(e){ if (e.key === "Escape") setSelCell(null); }
  document.addEventListener("mousedown", onDown); document.addEventListener("touchstart", onDown, { passive:true });
  window.addEventListener("scroll", onScroll, true); window.addEventListener("resize", onResize); document.addEventListener("keydown", onKey);
  return function(){ document.removeEventListener("mousedown", onDown); document.removeEventListener("touchstart", onDown); window.removeEventListener("scroll", onScroll, true); window.removeEventListener("resize", onResize); document.removeEventListener("keydown", onKey); };
 }, [selCell]);
 // Puts the shift picker where it fits: below the cell if there's room, otherwise
 // above it, kept inside the screen, and scrollable on its own if it's taller than the space.
 function popPlacement(r) {
  var W = 248, M = 8, vw = window.innerWidth, vh = window.innerHeight;
  var base = { position:"fixed", zIndex:1000, width:W, boxSizing:"border-box", background:T.surface, border:"1px solid "+T.border, borderRadius:10, padding:8, boxShadow:"0 12px 32px rgba(0,0,0,0.35)", overflowY:"auto", overscrollBehavior:"contain", WebkitOverflowScrolling:"touch", textAlign:"left" };
  if (!r) return { ...base, top:M, left:M, maxHeight:vh - 2*M };
  var left = Math.max(M, Math.min(vw - W - M, r.left + r.width/2 - W/2));
  var below = vh - r.bottom - M - 4, above = r.top - M - 4;
  if (below >= 260 || below >= above) return { ...base, left:left, top:r.bottom + 4, maxHeight:Math.max(120, below) };
  return { ...base, left:left, bottom:vh - r.top + 4, maxHeight:Math.max(120, above) };
 }
 // Drop overrules for people who are no longer on the team
 useEffect(function(){ if (!emps.length) return; setOverruled(function(p){ var keep = p.filter(function(c){ return emps.some(function(e){ return c.indexOf(e.name+" ") === 0; }); }); return keep.length === p.length ? p : keep; }); }, [emps.length]);
 useEffect(function(){ sv("sr_ind", industry); }, [industry]);
  useEffect(function(){ sv("sr_payroll", payroll);   }, [payroll]);
 useEffect(function(){ if(user) sv("sr_uid", user.id); }, [user]);

 function showT(msg, type) { setToast({msg:msg,type:type||"success"}); setTimeout(function(){setToast(null);},2800); }

 var isAdmin = user && user.role === "admin";
 // A beta feature shows only at properties in the beta program, once a manager
 // switches it on, and to staff too only when the audience is "everyone".
 function isBetaOn(id) { return betaProgram && !!betaFeatures[id] && (betaAudience === "everyone" || !!isAdmin); }
 function saveBeta(patch, okMsg) {
  var prev = { features: betaFeatures, audience: betaAudience };
  if (patch.beta_features) setBetaFeatures(patch.beta_features);
  if (patch.beta_audience) setBetaAudience(patch.beta_audience);
  supabase.from("properties").update(patch).eq("id", user.property_id).then(function(res){
   if (res.error) { setBetaFeatures(prev.features); setBetaAudience(prev.audience); console.error("save beta settings failed:", res.error); showT("Couldn't save. Run beta-features.sql first.", "error"); }
   else showT(okMsg);
  });
 }
 // Open shifts: today and later. Refreshed whenever the Open Shifts tab opens,
 // so claims from other phones show up without a full reload.
 useEffect(function(){
  if (!user || !user.property_id) return;
  supabase.from("open_shifts").select("*").eq("property_id", user.property_id)
   .gte("work_date", isoDate(new Date())).order("work_date", { ascending:true })
   .then(function(res){
    if (res.error) { console.error("load open shifts failed:", res.error); return; }
    setOpens((res.data||[]).map(mapOpenShift));
   });
 }, [user && user.property_id, tab==="openShifts"]);
 useEffect(function(){ if (user && !isAdmin && tab === "schedule") setTab("myschedule"); }, [user && user.role, tab]);
 useEffect(function(){ if (!timeClockOn && (tab === "clockin" || tab === "timeclock")) setTab(isAdmin ? "schedule" : "myschedule"); }, [timeClockOn, tab]);
 var indRoles = (INDUSTRIES[industry] && INDUSTRIES[industry].roles) || INDUSTRIES.general.roles;

 // Derived week data - must be before allConflicts
 var weekLabel = fmtWeekRange(weekOff);
 var weekStartIso = isoDate(getWeekStart(weekOff));
 var weekEndIso = (function(){ var d = getWeekStart(weekOff); d.setDate(d.getDate()+6); return isoDate(d); })();
 var weekSched = (sched[weekOff] && typeof sched[weekOff] === "object") ? sched[weekOff] : { Mon:{}, Tue:{}, Wed:{}, Thu:{}, Fri:{}, Sat:{}, Sun:{} };
 var weekKey = isoDate(getWeekStart(weekOff));
 var weekPub = publishMap[weekKey] || null;
 var isPublished = !!weekPub;
 var editedSince = weekPub && weekPub.editedSince;
 var isPastWeek = weekOff < 0;
 var isFutureWeek = weekOff > 0;

 var allConflicts = [];
 emps.forEach(function(e) {
 DAYS.forEach(function(d){
  if (!weekSched[d] || !weekSched[d][e.id]) return;
  var shift = weekSched[d][e.id];
  var dateStr = dayToISODate(weekOff, d);
  // Check approved time off first — this is the strongest conflict
  var onApprovedPTO = ptos.some(function(p){ return p.eid===e.id && p.status==="approved" && dateStr>=p.startDate && dateStr<=(p.endDate||p.startDate); });
  if (onApprovedPTO) { allConflicts.push(e.name+" on "+d+" (approved time off)"); return; }
  // Check day-level availability
  if (e.avail.indexOf(d) < 0) { allConflicts.push(e.name+" on "+d+" (unavailable day)"); return; }
  // Check shift-window availability
  var shiftAvail = e.shiftAvail && e.shiftAvail[d];
  if (shiftAvail && shiftAvail.length > 0 && shiftAvail.indexOf(shift) < 0) {
    allConflicts.push(e.name+" on "+d+" (unavailable for "+shift+")");
  }
});
 var h = weekHours(e.id, weekSched, shiftDefs);
 if(h > e.max) allConflicts.push(e.name+" over max hours ("+h+"h / "+e.max+"h)");
 });
 var conflicts = allConflicts.filter(function(c){ return overruled.indexOf(c)<0; });

 var volSummary = orderedDays().map(function(d){
  var v = dailyVol[dayToISODate(weekOff, d)];
  var s = suggestCover(v, volThresholds);
  if (!s) return null;
  return d+": "+(v.arrivals||0)+" arrivals, "+(v.departures||0)+" departures, "+(v.occupancy||0)+"% occupancy — needs "+s.am+" morning"+(s.mid?", "+s.mid+" mid":"")+", "+s.pm+" evening";
 }).filter(Boolean).join(" | ");
 // A request stays on the main Requests list until its date has passed,
 // then it moves to History. Nothing is ever deleted.
 var reqToday = isoDate(new Date());
 function ptoLastDay(r){ return r.endDate || r.startDate || ""; }
 function reqIsPast(d){ return !!d && d < reqToday; }
 var curPtos = ptos.filter(function(r){ return !reqIsPast(ptoLastDay(r)); });
 var pastPtos = ptos.filter(function(r){ return reqIsPast(ptoLastDay(r)); });
 var curSwaps = swaps.filter(function(r){ return !reqIsPast(r.workDate); });
 var pastSwaps = swaps.filter(function(r){ return reqIsPast(r.workDate); });
 var pendingSwaps = curSwaps.filter(function(r){return r.status==="pending";}).length;
 var pendingPTO = curPtos.filter(function(r){return r.status==="pending";}).length;
 var pendingCall = callins.filter(function(r){return r.status==="pending";}).length;
 var pendingAll = pendingSwaps + pendingPTO + pendingCall;

 function handleLogin(u) { setUser(u); showT("Welcome back, "+u.name.split(" ")[0]+"!"); }
 // UNREACHABLE, and never worked: this only ever built a local object with a
 // fake id, threw the password away, and never touched Supabase Auth, the
 // properties table or the profiles table. Real workspaces are created by
 // api/provision-property.js. Do not wire this back up as-is.
 function handleSignup(d) {
 var acc = {id:"admin_"+Date.now(),name:d.name,email:d.email,role:"admin",eid:null};
 setAccounts(function(p){return p.concat([acc]);});
 setIndustry(d.industry);
    if (d.payroll) setPayroll(d.payroll);
    if (d.rooms) { setRoomCount(d.rooms); setVolThresholds(seedThresholds(d.rooms)); }
 setUser(acc);
 showT("Workspace created! Welcome, "+d.name.split(" ")[0]+".");
 }
 function logout() {
  supabase.auth.signOut();
  setUser(null);
  localStorage.removeItem("sr_last_active");
 }

 // Session timeout: auto-logout after 8 hours inactivity
 useEffect(function(){
  if (!user) return;
  sv("sr_last_active", Date.now());
  var id = setInterval(function(){
   var lastActive = ld("sr_last_active", Date.now());
   if (Date.now() - lastActive > 8 * 60 * 60 * 1000) {
    showT("Session expired — please sign in again.", "error");
    setTimeout(function(){ logout(); }, 2500);
   } else {
    sv("sr_last_active", _lastActivity);
   }
  }, 60000);
  return function(){ clearInterval(id); };
 }, [user]);

 function saveVolume(dateStr, field, value) {
  var v = value === "" ? null : Number(value);
  if (v !== null && (isNaN(v) || v < 0)) { showT("Enter a number of 0 or more","error"); return; }
  if (field === "occupancy" && v !== null && v > 100) { showT("Occupancy is a percentage — 0 to 100","error"); return; }
  var next = {...(dailyVol[dateStr] || {})};
  next[field] = v;
  setDailyVol(function(p){ var n={...p}; n[dateStr]=next; return n; });
  supabase.from("daily_volume").upsert({
   property_id: user.property_id,
   work_date: dateStr,
   arrivals: next.arrivals === undefined ? null : next.arrivals,
   departures: next.departures === undefined ? null : next.departures,
   occupancy: next.occupancy === undefined ? null : next.occupancy,
  }, { onConflict: "property_id,work_date" }).then(function(res){
   if (res.error) { console.error("daily volume save failed:", res.error); showT("Saved locally, but the server save failed","error"); }
  });
 }
 function publishWeek() {
  setPublishBusy(true);
  var now = new Date().toISOString();
  var wasPosted = isPublished;   // reposting = "your schedule was updated" email
  var postedWeek = weekKey;
  supabase.from("schedule_publish").upsert({
   property_id: user.property_id,
   week_start: weekKey,
   published_at: now,
   published_by: user.id,
   edited_since: null,
  }, { onConflict: "property_id,week_start" }).then(function(res){
   setPublishBusy(false);
   if (res.error) { console.error("publish failed:", res.error); showT("Couldn't post the schedule — check connection","error"); return; }
   setPublishMap(function(p){ var n={...p}; n[weekKey]={publishedAt:now, editedSince:null}; return n; });
   writeAudit("SCHEDULE_PUBLISHED", weekKey, user.id);
   showT("Schedule posted — your team can see it now");
   sendNotification({ type:"schedule_posted", weekStart:postedWeek, repost:wasPosted }, function(r){
    if (r && (r.sent > 0 || r.pushed > 0)) showT("Sent everyone their schedule · "+reachMsg(r));
    else if (r && r.errors && r.errors.length) showT("Schedule posted, but notifications didn't send — check Resend","error");
   });
  });
 }
 // Re-sends this week's posted schedule to everyone with an email on file,
 // without unposting. Uses the same "Schedule posted" email.
 function emailWeek() {
  setEmailBusy(true);
  var done = false;
  var guard = setTimeout(function(){ if (!done) { setEmailBusy(false); showT("The email server didn't answer. Try again in a minute.","error"); } }, 20000);
  sendNotification({ type:"schedule_posted", weekStart:weekKey, repost:false }, function(r){
   done = true; clearTimeout(guard); setEmailBusy(false);
   if (r && (r.sent > 0 || r.pushed > 0)) showT("Sent this week's schedule · "+reachMsg(r));
   else if (r && r.skipped === "no_key") showT("Email isn't set up on the server yet","error");
   else if (r && r.errors && r.errors.length) showT("The emails didn't send. Check Resend.","error");
   else if (r && r.error) showT(r.error,"error");
   else showT("Nobody has an email saved or phone notifications on. Add emails in Settings → Team emails.","info");
  });
 }
 function reachMsg(r) {
  var parts = [];
  if (r.sent > 0) parts.push(r.sent+" email"+(r.sent===1?"":"s"));
  if (r.pushed > 0) parts.push(r.pushed+" phone"+(r.pushed===1?"":"s"));
  return parts.join(", ");
 }
 function unpublishWeek() {
  setPublishBusy(true);
  supabase.from("schedule_publish").delete()
   .eq("property_id", user.property_id).eq("week_start", weekKey)
   .then(function(res){
    setPublishBusy(false);
    if (res.error) { console.error("unpublish failed:", res.error); showT("Couldn't unpost — check connection","error"); return; }
    setPublishMap(function(p){ var n={...p}; delete n[weekKey]; return n; });
    writeAudit("SCHEDULE_UNPUBLISHED", weekKey, user.id);
    showT("Schedule unposted — hidden from your team again","info");
   });
 }
 // A posted week that changes stays visible, but the admin gets a nudge to
 // tell the team. Only writes the flag once per round of edits.
 // Pass a date ("2026-11-12") to flag the week that date falls in; no
 // argument flags the week on screen. Approved swaps can land in a week
 // that isn't loaded, so the database update only touches a row that is
 // actually posted and not already flagged.
 function markWeekEdited(dateStr) {
  var key = weekKey;
  if (dateStr) {
   var d = new Date(dateStr+"T00:00:00");
   if (isNaN(d.getTime())) return;
   d.setDate(d.getDate() - ((d.getDay() - APP_WEEK_START_DOW + 7) % 7));
   key = isoDate(d);
  }
  var known = publishMap[key];
  if (known && known.editedSince) return;
  if (!dateStr && !known) return;
  var now = new Date().toISOString();
  setPublishMap(function(p){
   var n={...p};
   if (n[key] && !n[key].editedSince) n[key] = { publishedAt:n[key].publishedAt, editedSince:now };
   return n;
  });
  supabase.from("schedule_publish").update({ edited_since: now })
   .eq("property_id", user.property_id).eq("week_start", key).is("edited_since", null)
   .then(function(res){ if (res.error) console.error("mark edited failed:", res.error); });
 }
 function saveWeekStart(dow) {
  var name = DOW_TO_DAYNAME[dow] || "Mon";
  setWeekStartDow(dow);
  supabase.from("properties").update({ week_start: name }).eq("id", user.property_id).then(function(res){
   if (res.error) { console.error("week_start save failed:", res.error); showT("Couldn't save — check connection","error"); }
   else showT("Week now starts on "+name+"day");
  });
 }
 function changeOwnPassword() { setChangePwOpen(true); }
 async function deleteOwnAccount(done) {
  var sessionRes = await supabase.auth.getSession();
  var accessToken = sessionRes.data.session ? sessionRes.data.session.access_token : null;
  if (!accessToken) { showT("Not signed in — can't delete account","error"); if (done) done(); return; }
  try {
   var apiRes = await fetch("/api/delete-account", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + accessToken },
   });
   var apiData = await apiRes.json();
   if (!apiRes.ok) {
    console.error("account deletion failed:", apiData);
    showT(apiData.error || "Couldn't delete your account", "error");
    if (done) done();
    return;
   }
   writeAudit("ACCOUNT_DELETED", "self", user.id);
   showT("Your account has been deleted.");
   setTimeout(function(){ logout(); }, 1800);
  } catch (err) {
   console.error("account deletion request failed:", err);
   showT("Couldn't reach the server — try again","error");
   if (done) done();
  }
 }
 function saveThresholds(next) {
  setVolThresholds(next);
  supabase.from("properties").update({ vol_thresholds: next }).eq("id", user.property_id).then(function(res){
   if (res.error) { console.error("thresholds save failed:", res.error); showT("Couldn't save staffing rules — check connection","error"); }
   else showT("Staffing rules updated");
  });
 }
 function saveRoomCount(n) {
  setRoomCount(n);
  supabase.from("properties").update({ room_count: n }).eq("id", user.property_id).then(function(res){
   if (res.error) console.error("room count save failed:", res.error);
  });
 }
 function syncScheduleCellByDate(dateStr, eid, shiftId) {
  supabase.from("schedule_entries").upsert({
   property_id: user.property_id,
   work_date: dateStr,
   employee_id: eid,
   shift_id: shiftId,
  }, { onConflict: "property_id,work_date,employee_id" }).then(function(res){
   if (res.error) { console.error("schedule sync failed:", res.error); showT("Saved locally, but the server save failed","error"); }
  });
 }
 function syncScheduleCellDeleteByDate(dateStr, eid) {
  supabase.from("schedule_entries").delete()
   .eq("property_id", user.property_id).eq("work_date", dateStr).eq("employee_id", eid)
   .then(function(res){ if (res.error) console.error("schedule delete sync failed:", res.error); });
  // A custom time belongs to the shift. When the shift goes, so does its custom time,
  // or it comes back on whatever shift lands in that cell later.
  clearOverrideByDate(dateStr, eid);
 }
 function clearOverrideByDate(dateStr, eid) {
  var k = dateStr + "_" + eid;
  setShiftOverrides(function(p){ if (!p[k]) return p; var n = {...p}; delete n[k]; return n; });
  supabase.from("shift_overrides").delete()
   .eq("property_id", user.property_id).eq("work_date", dateStr).eq("employee_id", eid)
   .then(function(res){ if (res.error) console.error("override delete failed:", res.error); });
 }
 // When a shift changes hands (swap, call-in cover), its custom time goes with it.
 // Call this before the old person's shift is deleted.
 function moveOverrideByDate(dateStr, fromEid, toEid) {
  var ov = shiftOverrides[dateStr + "_" + fromEid];
  if (!ov) return;
  setShiftOverrides(function(p){ var n = {...p}; n[dateStr + "_" + toEid] = { start: ov.start, end: ov.end }; return n; });
  supabase.from("shift_overrides").upsert({
   property_id: user.property_id, work_date: dateStr, employee_id: toEid, start_time: ov.start, end_time: ov.end,
  }, { onConflict: "property_id,work_date,employee_id" }).then(function(res){ if (res.error) console.error("override move failed:", res.error); });
 }
 function syncScheduleCell(weekOffArg, day, eid, shiftId) {
  syncScheduleCellByDate(dayToISODate(weekOffArg, day), eid, shiftId);
 }
 function syncScheduleCellDelete(weekOffArg, day, eid) {
  syncScheduleCellDeleteByDate(dayToISODate(weekOffArg, day), eid);
 }
 // Applies a schedule change to whichever locally-cached week actually contains
 // this real date — used when approving a swap that may not be for the week
 // currently on screen.
 function applyLocalScheduleChange(dateStr, fromEid, toEid, shiftId) {
  setSched(function(p) {
   var n = {...p};
   Object.keys(n).forEach(function(wk) {
    var wkStart = getWeekStart(Number(wk));
    var wkEnd = new Date(wkStart); wkEnd.setDate(wkStart.getDate()+6);
    if (dateStr >= isoDate(wkStart) && dateStr <= isoDate(wkEnd)) {
     var dayIdx = Math.round((new Date(dateStr+"T00:00:00") - wkStart) / 86400000);
     var dayName = orderedDays()[dayIdx];
     if (dayName) {
      var w = {...(n[wk]||{})};
      w[dayName] = {...(w[dayName]||{})};
      if (fromEid != null) delete w[dayName][fromEid];
      if (toEid != null) w[dayName][toEid] = shiftId;
      n[wk] = w;
     }
    }
   });
   return n;
  });
 }

 // Inserts a real timeclock punch and returns its id (or null on failure), so
 // callers can put the real database id in local state instead of a fake one.
 async function syncPunchInsert(eid, type, tsMillis, isOverride) {
  var res = await supabase.from("timeclock_punches").insert({
   property_id: user.property_id,
   employee_id: eid,
   punch_type: type,
   punched_at: new Date(tsMillis).toISOString(),
   is_override: !!isOverride,
   overridden_by: isOverride ? user.id : null,
  }).select().single();
  if (res.error || !res.data) { console.error("timeclock insert failed:", res.error); showT("Saved locally, but the server save failed","error"); return null; }
  return res.data.id;
 }

 // Resolves a shift's real color theme (set when it was created in Shift Types)
 // instead of assuming the shift's own name/id happens to match a preset color name.
 function shiftColor(shiftId) {
  var def = shiftDefs.find(function(d){ return d.id === shiftId; });
  return (def && SC[def.color]) || SC[shiftId] || SC["Day 9-5"];
 }

 function assignShift(day, eid, shift) {
 if (isPastWeek) { showT("Past schedules are locked and cannot be changed","error"); return; }
 // A custom time was set for the old shift type. Don't carry it onto a different one.
 var prevShift = weekSched[day] && weekSched[day][eid];
 if (prevShift && prevShift !== shift && shiftOverrides[overrideKey(weekOff, day, eid)]) clearOverrideByDate(dayToISODate(weekOff, day), eid);
 setSched(function(p) {
 var n = {...p};
 var w = {...(n[weekOff]||{})};
 w[day] = {...(w[day]||{})};
 w[day][eid] = shift;
 n[weekOff] = w;
 return n;
 });
 setSelCell(null); markWeekEdited(); showT("Shift assigned");
 syncScheduleCell(weekOff, day, eid, shift);
 }
 function removeShift(day, eid) {
 if (isPastWeek) { showT("Past schedules are locked and cannot be changed","error"); return; }
 setSched(function(p) {
 var n = {...p};
 var w = {...(n[weekOff]||{})};
 w[day] = {...(w[day]||{})};
 delete w[day][eid];
 n[weekOff] = w;
 return n;
 });
 markWeekEdited();
 showT("Shift removed","info");
 syncScheduleCellDelete(weekOff, day, eid);
 }
 // ── Drag a shift to another cell ────────────────────
 // from: { day, eid, shift, label }   to: { day, eid?, sid? }  (eid defaults to the same person; sid changes the shift type)
 function moveShiftCell(from, to) {
  if (isPastWeek) { showT("Past schedules are locked and cannot be changed","error"); return; }
  var tEid = to.eid != null ? to.eid : from.eid, tSid = to.sid || from.shift;
  if (to.day === from.day && String(tEid) === String(from.eid) && tSid === from.shift) return;
  if (shiftOverrides[overrideKey(weekOff, from.day, from.eid)] || shiftOverrides[overrideKey(weekOff, to.day, tEid)]) { showT("Shifts with custom times can't be dragged yet. Tap to change them.","error"); return; }
  var target = weekSched[to.day] && weekSched[to.day][tEid];
  var sameCell = to.day === from.day && String(tEid) === String(from.eid);
  setSched(function(p) {
   var n = {...p}, w = {...(n[weekOff]||{})};
   w[from.day] = {...(w[from.day]||{})}; w[to.day] = {...(w[to.day]||{})};
   if (sameCell) { w[to.day][tEid] = tSid; }
   else { w[to.day][tEid] = tSid; if (target) w[from.day][from.eid] = target; else delete w[from.day][from.eid]; }
   n[weekOff] = w; return n;
  });
  markWeekEdited();
  syncScheduleCell(weekOff, to.day, tEid, tSid);
  if (!sameCell) { if (target) syncScheduleCell(weekOff, from.day, from.eid, target); else syncScheduleCellDelete(weekOff, from.day, from.eid); }
  var who = (emps.find(function(e){ return String(e.id) === String(tEid); }) || {}).name || "";
  showT(sameCell ? "Changed to " + ((shiftDefs.find(function(s){ return s.id === tSid; }) || {}).label || tSid) : target && !sameCell ? "Swapped" : "Moved to " + who.split(" ")[0] + " · " + to.day);
 }
 var [setupTick, setSetupTick] = useState(0); // re-render after a step is ticked on this device
 var [hasPosted, setHasPosted] = useState(false);
 useEffect(function(){
  if (!user || !user.property_id || user.role !== "admin") return;
  supabase.from("schedule_publish").select("week_start").eq("property_id", user.property_id).limit(1).then(function(res){ if (res.data && res.data.length) setHasPosted(true); });
 }, [user && user.property_id]);
 useEffect(function(){ if (user && user.property_id && tab === "settings" && !setupGet(user.property_id, "prefs")) { setupSet(user.property_id, "prefs"); setSetupTick(function(x){ return x + 1; }); } }, [tab, user && user.property_id]);
 var [cellDrag, setCellDrag] = useState(null); // { from, x, y, over } once a drag has started
 var cellDragRef = useRef(null);               // pending/active drag, read by the window listeners
 function beginCellDrag(e, from) {
  if (isPastWeek || e.button > 0) return;
  var touch = e.pointerType === "touch";
  var st = { from:from, sx:e.clientX, sy:e.clientY, x:e.clientX, y:e.clientY, over:null, started:false, timer:null };
  cellDragRef.current = st;
  function dropAt(x, y){ var el = document.elementFromPoint(x, y), t = el && el.closest ? el.closest("[data-drop-day]") : null; if (!t) return null; return { day:t.getAttribute("data-drop-day"), eid:t.getAttribute("data-drop-eid") || null, sid:t.getAttribute("data-drop-sid") || null }; }
  function start(){ st.started = true; document.body.style.userSelect = "none"; try { window.getSelection().removeAllRanges(); } catch(err) {} setCellDrag({ from:st.from, x:st.x, y:st.y, over:dropAt(st.x, st.y) }); try { navigator.vibrate && navigator.vibrate(10); } catch(err) {} }
  if (touch) st.timer = setTimeout(start, 280);
  function mv(ev){
   st.x = ev.clientX; st.y = ev.clientY;
   var far = Math.abs(ev.clientX - st.sx) + Math.abs(ev.clientY - st.sy) > 7;
   if (!st.started) { if (touch) { if (far) cleanup(); return; } if (!far) return; start(); }
   setCellDrag({ from:st.from, x:st.x, y:st.y, over:dropAt(st.x, st.y) });
  }
  function noScroll(ev){ if (st.started) ev.preventDefault(); }
  function up(){
   var started = st.started, over = started ? dropAt(st.x, st.y) : null;
   cleanup();
   if (started) {
    // swallow the click that follows the drop so the shift menu doesn't pop open
    var eat = function(ce){ ce.stopPropagation(); ce.preventDefault(); window.removeEventListener("click", eat, true); };
    window.addEventListener("click", eat, true); setTimeout(function(){ window.removeEventListener("click", eat, true); }, 50);
    if (over) moveShiftCell(st.from, { day:over.day, eid:over.eid ? (isNaN(Number(over.eid)) ? over.eid : Number(over.eid)) : null, sid:over.sid });
   }
  }
  function key(ev){ if (ev.key === "Escape") cleanup(); }
  function cleanup(){ clearTimeout(st.timer); cellDragRef.current = null; setCellDrag(null); document.body.style.userSelect = ""; window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cleanup); window.removeEventListener("touchmove", noScroll); window.removeEventListener("keydown", key); }
  window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", cleanup); window.addEventListener("touchmove", noScroll, { passive:false }); window.addEventListener("keydown", key);
 }
 function isDropOver(day, eid, sid) { var o = cellDrag && cellDrag.over; if (!o || o.day !== day) return false; if (eid != null && o.eid != null && String(o.eid) !== String(eid)) return false; if (sid && o.sid !== sid) return false; if (eid != null && o.eid == null) return false; return true; }

 function doRemove(emp) {
 setEmps(function(p){return p.filter(function(e){return e.id!==emp.id;});});
 setAccounts(function(p){return p.filter(function(a){return a.eid!==emp.id;});});
 setSched(function(p){ var n={...p}; Object.keys(n).forEach(function(wk){ var w={}; DAYS.forEach(function(d){ var dd={...((n[wk]&&n[wk][d])||{})}; delete dd[emp.id]; w[d]=dd; }); n[wk]=w; }); return n; });
 setConfirmRm(null);
 showT(emp.name+" removed","info");
 supabase.from("employees").delete().eq("id", emp.id).then(function(res){
  if (res.error) { console.error("employee delete failed:", res.error); showT("Removed locally, but the server delete failed — check connection","error"); }
 });
 }

 async function addEmp() {
  if (addingEmp) return;
  var nameClean  = sanitize(newEmp.name.trim());
  var emailClean = newEmp.email.toLowerCase().trim();
  if (!nameClean)  { showT("Name required","error"); return; }
  if (!emailClean) { showT("Email required","error"); return; }
  if (!newEmp.pw.trim()) { showT("Password required","error"); return; }
  if (newEmp.pw.length < 8) { showT("Password must be at least 8 characters","error"); return; }
  if (accounts.find(function(a){ return a.email.toLowerCase()===emailClean; })) { showT("Email already exists","error"); return; }
  setAddingEmp(true);
  var res = await supabase.from("employees").insert({
   property_id: user.property_id,
   name: nameClean,
   role: newEmp.role||indRoles[0],
   avail: newEmp.avail,
   max_hours: newEmp.max,
   dept_id: newEmp.dept || null,
   shift_avail: {},
  }).select().single();
  if (res.error || !res.data) {
   console.error("employee insert failed:", res.error);
   showT("Couldn't save employee to the server — check connection","error");
   setAddingEmp(false);
   return;
  }
  var emp = { id:res.data.id, name:nameClean, role:res.data.role, avail:newEmp.avail, shiftAvail:{}, max:newEmp.max, dept:newEmp.dept||"" };

  // Create their REAL login via the serverless function (needs the secret service-role
  // key, which only exists server-side — never in this browser code).
  var sessionRes = await supabase.auth.getSession();
  var accessToken = sessionRes.data.session ? sessionRes.data.session.access_token : null;
  var loginCreated = false;
  if (accessToken) {
   try {
    var apiRes = await fetch("/api/create-employee-login", {
     method: "POST",
     headers: { "Content-Type": "application/json", "Authorization": "Bearer " + accessToken },
     body: JSON.stringify({ name: nameClean, email: emailClean, password: newEmp.pw, role: newEmp.isAdmin?"admin":"employee", employeeId: emp.id }),
    });
    var apiData = await apiRes.json();
    if (!apiRes.ok) { console.error("login creation failed:", apiData); showT("Employee saved, but login creation failed: " + apiData.error, "error"); }
    else { loginCreated = true; }
   } catch (err) {
    console.error("login creation request failed:", err);
    showT("Employee saved, but couldn't reach the server to create their login","error");
   }
  }

  // Local account entry is only used for the "has a login" badge. Never store the
  // password here — the real login lives in Supabase Auth.
  var acc = { id:"acc"+Date.now(), name:nameClean, email:emailClean, role:newEmp.isAdmin?"admin":"employee", eid:emp.id };
  setEmps(function(p){ return p.concat([emp]); });
  setAccounts(function(p){ return p.concat([acc]); });
  setNewEmp({ name:"", role:"", avail:[], max:40, email:"", pw:"", isAdmin:false, dept:"" });
  setAddEmpOpen(false);
  showT(loginCreated ? nameClean+" added — they can log in now" : nameClean+" added");
  setAddingEmp(false);
 }

 function colorFor(id) {
  var e = emps.find(function(x){ return String(x.id)===String(id); });
  return (e && e.color) || avatarBg(id);
 }

 // Looks up an employee's name live from current emps, instead of trusting a
 // name cached at load time — fixes requests showing blank if PTO/swaps
 // finished loading before the employees list did.
 function empName(eid, cachedName) {
  var e = emps.find(function(x){ return String(x.id)===String(eid); });
  return (e && e.name) || cachedName || "Unknown employee";
 }

 async function setEmpColor(emp, color) {
  setEmps(function(p){ return p.map(function(e){ return e.id===emp.id ? {...e,color:color} : e; }); });
  setColorPickerFor(null);
  var res = await supabase.from("employees").update({ color: color }).eq("id", emp.id);
  if (res.error) { console.error("color update failed:", res.error); showT("Couldn't save color — check connection","error"); }
 }

 function toggleAdmin(accId) {
 setAccounts(function(p){ return p.map(function(a){ return a.id===accId ? {...a,role:a.role==="admin"?"employee":"admin"} : a; }); });
 showT("Role updated");
 }

 async function resetPassword(acc) {
  var pw = window.prompt("New password for "+acc.email+" (min 8 characters):");
  if (!pw) return;
  if (pw.length < 8) { showT("Password must be at least 8 characters","error"); return; }
  var sessionRes = await supabase.auth.getSession();
  var accessToken = sessionRes.data.session ? sessionRes.data.session.access_token : null;
  if (!accessToken) { showT("Not signed in — can't reset password","error"); return; }
  try {
   var apiRes = await fetch("/api/reset-employee-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + accessToken },
    body: JSON.stringify({ email: acc.email, newPassword: pw }),
   });
   var apiData = await apiRes.json();
   if (!apiRes.ok) { console.error("password reset failed:", apiData); showT("Reset failed: " + apiData.error, "error"); }
   else { showT("Password reset for "+acc.email); }
  } catch (err) {
   console.error("password reset request failed:", err);
   showT("Couldn't reach the server to reset password","error");
  }
 }

 // Saves a request's status and confirms the database really changed.
 // Before, a blocked save failed silently and the request reappeared on refresh.
 // The database stores a decline as "denied"; the app calls it "rejected".
 function saveReqStatus(table, id, status) {
  var dbStatus = status==="rejected" ? "denied" : status;
  return supabase.from(table).update({ status: dbStatus }).eq("id", id).select("id").then(function(res){
   if (res.error || !res.data || res.data.length===0) {
    console.error(table+" status save failed:", res.error || "0 rows updated — blocked by database permissions");
    showT(res.error ? ("Couldn't save — "+res.error.message) : "Couldn't save — the database blocked this change","error");
    return false;
   }
   return true;
  });
 }
 var STATUS_WORD = { approved:"approved", rejected:"declined", pending:"reopened", cancelled:"cancelled" };
 // Admins add time off directly (for themselves or anyone) — it's approved
 // on the spot, so auto-generate and the grid skip those days right away.
 async function addAdminPTO() {
  var eid = Number(adminPto.eid || user.eid);
  if (!eid) { showT("Pick who the time off is for","error"); return; }
  if (!adminPto.start) { showT("Pick a start date","error"); return; }
  var end = adminPto.end || adminPto.start;
  if (end < adminPto.start) { showT("End date is before the start date","error"); return; }
  setAdminPtoSaving(true);
  var res = await supabase.from("pto_requests").insert({
   property_id: user.property_id, employee_id: eid, pto_type: adminPto.type,
   start_date: adminPto.start, end_date: end, reason: sanitize(adminPto.note), status: "approved",
  }).select().single();
  setAdminPtoSaving(false);
  if (res.error || !res.data) { console.error("admin PTO add failed:", res.error); showT(res.error ? ("Couldn't save — "+res.error.message) : "Couldn't save time off","error"); return; }
  var emp = emps.find(function(e){ return Number(e.id)===eid; });
  setPtos(function(p){ return [{ id:res.data.id, eid:eid, ename:emp?emp.name:"", type:adminPto.type, startDate:adminPto.start, endDate:end, note:sanitize(adminPto.note), status:"approved" }].concat(p); });
  writeAudit("PTO_ADDED_BY_ADMIN", (emp?emp.name:"employee "+eid)+" · "+adminPto.type+" · "+auditRange(adminPto.start, end), user.id);
  setAdminPto({ eid:"", type:PTO_TYPES[0], start:"", end:"", note:"" });
  setAdminPtoOpen(false);
  var removed = await clearShiftsForTimeOff(eid, adminPto.start, end);
  showT("Time off added — "+(emp?emp.name.split(" ")[0]:"they")+" won't be scheduled those days"+shiftsRemovedMsg(removed));
 }
 // Approving moves the shift, so it can only happen once per request.
 // Approved swaps can't be reopened (that left the schedule swapped);
 // the manager edits the schedule directly if a swap needs undoing.
 var approvingSwaps = {};
 function approveSwap(req) {
 if (req.status !== "pending" || approvingSwaps[req.id]) return;
 approvingSwaps[req.id] = true;
 var to=emps.find(function(e){return e.id===req.toId;}); var from=emps.find(function(e){return e.id===req.fromId;});
 if(!to||!from) { showT("Couldn't find one of the employees on this swap","error"); return; }
 var dateStr = req.workDate || dayToISODate(weekOff, req.day);
 saveReqStatus("swap_requests", req.id, "approved").then(function(ok){
  if (!ok) { delete approvingSwaps[req.id]; return; }
  applyLocalScheduleChange(dateStr, from.id, to.id, req.shift);
  moveOverrideByDate(dateStr, from.id, to.id);
  setSwaps(function(p){return p.map(function(r){return r.id===req.id?{...r,status:"approved"}:r;});});
  showT("Swap approved"); writeAudit("SWAP_APPROVED", from.name+" \u2192 "+to.name+" · "+auditDay(dateStr), user.id);
  syncScheduleCellDeleteByDate(dateStr, from.id);
  syncScheduleCellByDate(dateStr, to.id, req.shift);
  markWeekEdited(dateStr);
  sendNotification({ type:"request_decided", kind:"swap", id:req.id });
 });
 }
 function setSwapStatus(id, status) {
  saveReqStatus("swap_requests", id, status).then(function(ok){
   if (!ok) return;
   setSwaps(function(p){return p.map(function(r){return r.id===id?{...r,status:status}:r;});});
   var sw = swaps.find(function(r){ return r.id===id; });
   showT("Swap "+(STATUS_WORD[status]||status)); writeAudit("SWAP_"+(status==="rejected"?"DECLINED":status==="pending"?"REOPENED":status.toUpperCase()), sw ? (sw.from+" \u2192 "+sw.to+" · "+auditDay(sw.workDate)) : "swap "+id, user.id);
   if (status !== "pending") sendNotification({ type:"request_decided", kind:"swap", id:id });
  });
 }

 async function submitSwap() {
 if (!swapForm.toId) { showT("Select a colleague","error"); return; }
 var toEmp=emps.find(function(e){return e.id===Number(swapForm.toId);}); var myEmp=emps.find(function(e){return e.id===user.eid;});
    var theirActualShift = (weekSched[swapForm.day] && weekSched[swapForm.day][Number(swapForm.toId)]) || swapForm.shift;
    var myActualShift = (weekSched[swapForm.day] && weekSched[swapForm.day][user.eid]) || swapForm.shift;
    var workDate = dayToISODate(weekOff, swapForm.day);
    var res = await supabase.from("swap_requests").insert({
     property_id: user.property_id, from_employee_id: user.eid, to_employee_id: Number(swapForm.toId),
     work_date: workDate, shift_id: theirActualShift, reason: sanitize(swapForm.reason), status: "pending",
    }).select().single();
    if (res.error || !res.data) { console.error("swap submit failed:", res.error); showT("Couldn't submit swap request — check connection","error"); return; }
 setSwaps(function(p){return p.concat([{id:res.data.id,fromId:user.eid,from:(myEmp&&myEmp.name)||user.name,toId:Number(swapForm.toId),to:(toEmp&&toEmp.name)||"",day:swapForm.day,workDate:workDate,shift:theirActualShift,myShift:myActualShift,reason:sanitize(swapForm.reason),status:"pending"}]);});
 setSwapForm({toId:"",day:DAYS[0],shift:"",reason:""});
 showT(tr("Swap request submitted"));
 writeAudit("SWAP_REQUESTED", ((toEmp&&toEmp.name)||"coworker")+" · "+auditDay(workDate), user.id);
 }

 async function submitPTO() {
 if (!ptoDate) { showT("Select a date","error"); return; }
 var myEmp=emps.find(function(e){return e.id===user.eid;});
 var res = await supabase.from("pto_requests").insert({
  property_id: user.property_id, employee_id: user.eid, pto_type: ptoType,
  start_date: ptoDate, end_date: ptoEnd||ptoDate, reason: sanitize(ptoNote), status: "pending",
 }).select().single();
 if (res.error || !res.data) { console.error("PTO submit failed:", res.error); showT("Couldn't submit request — check connection","error"); return; }
 setPtos(function(p){return p.concat([{id:res.data.id,eid:user.eid,ename:(myEmp&&myEmp.name)||user.name,type:ptoType,startDate:ptoDate,endDate:ptoEnd||ptoDate,note:sanitize(ptoNote),status:"pending"}]);});
 setPtoDate(null); setPtoEnd(null); setPtoNote("");
 showT(tr("Time-off request submitted"));
 writeAudit("TIME_OFF_REQUESTED", ptoType+" · "+auditRange(ptoDate, ptoEnd||ptoDate), user.id);
 }
 // Approved time off means they aren't working: take them off any shift
 // already scheduled from today through the end of the time off.
 // Past days are left alone. Resolves to how many shifts were removed.
 function clearShiftsForTimeOff(eid, start, end) {
  var today = isoDate(new Date());
  var from = start > today ? start : today;
  var to = end || start;
  if (!eid || !from || to < from) return Promise.resolve(0);
  return supabase.from("schedule_entries").delete()
   .eq("property_id", user.property_id).eq("employee_id", eid)
   .gte("work_date", from).lte("work_date", to)
   .select("work_date")
   .then(function(res){
    if (res.error) { console.error("clear shifts for time off failed:", res.error); showT("Time off saved, but their shifts on those days weren't removed","error"); return 0; }
    var dates = (res.data||[]).map(function(x){ return x.work_date; });
    dates.forEach(function(d){ applyLocalScheduleChange(d, eid, null, null); clearOverrideByDate(d, eid); markWeekEdited(d); });
    return dates.length;
   });
 }
 function shiftsRemovedMsg(n) { return n > 0 ? " · removed from "+n+" scheduled shift"+(n===1?"":"s") : ""; }
 function setPTOStatus(id, status) {
  var req = ptos.find(function(r){ return r.id===id; });
  saveReqStatus("pto_requests", id, status).then(function(ok){
   if (!ok) return;
   setPtos(function(p){return p.map(function(r){return r.id===id?{...r,status:status}:r;});});
   var cleared = (status==="approved" && req) ? clearShiftsForTimeOff(req.eid, req.startDate, req.endDate) : Promise.resolve(0);
   cleared.then(function(n){ showT("Time off "+(STATUS_WORD[status]||status)+shiftsRemovedMsg(n)); });
   writeAudit("TIME_OFF_"+(status==="rejected"?"DECLINED":status==="pending"?"REOPENED":status.toUpperCase()), req ? (empName(req.eid, req.ename)+" · "+req.type+" · "+auditRange(req.startDate, req.endDate)) : "request "+id, user.id);
   if (status !== "pending") sendNotification({ type:"request_decided", kind:"pto", id:id });
  });
 }

 function postOpen() {
 if (isPastWeek) { showT("Past weeks are locked","error"); return; }
 var shiftId = openForm.shift || (shiftDefs[0] && shiftDefs[0].id);
 if (!shiftId) { showT("Add a shift type first","error"); return; }
 var workDate = dayToISODate(weekOff, openForm.day);
 if (workDate < isoDate(new Date())) { showT("That day has already passed","error"); return; }
 var myEmp=emps.find(function(e){return e.id===user.eid;});
 supabase.from("open_shifts").insert({
  property_id: user.property_id, work_date: workDate, shift_id: shiftId,
  role: openForm.role || null, note: sanitize(openForm.note) || null,
  posted_name: (myEmp&&myEmp.name)||user.name,
 }).select().single().then(function(res){
  if (res.error || !res.data) { console.error("post open shift failed:", res.error); showT("Couldn't post — check connection","error"); return; }
  setOpens(function(p){ return p.concat([mapOpenShift(res.data)]).sort(function(a,b){ return a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : 0; }); });
  setOpenForm({day:DAYS[0],shift:"",role:"",note:""});
  showT("Open shift posted");
  writeAudit("OPEN_SHIFT_POSTED", shiftId+" · "+auditDay(workDate), user.id);
 });
 }
 function claimShift(id) {
 supabase.rpc("claim_open_shift", { p_id: id }).then(function(res){
  if (res.error || !res.data) {
   console.error("claim failed:", res.error);
   var taken = res.error && /taken/.test(res.error.message||"");
   showT(tr(taken ? "Someone already claimed that shift" : "Couldn't claim — check connection"),"error");
   if (taken) setOpens(function(p){ return p.filter(function(o){ return o.id!==id; }); });
   return;
  }
  var row = mapOpenShift(res.data);
  setOpens(function(p){return p.map(function(o){return o.id===id?row:o;});});
  showT(tr("Shift claimed - awaiting approval"));
  writeAudit("OPEN_SHIFT_CLAIMED", row.shift+" · "+auditDay(row.workDate), user.id);
 });
 }
 function approveOpen(s) {
 supabase.from("open_shifts").update({ status:"filled" }).eq("id", s.id).eq("status","pending_approval").select("id").then(function(res){
  if (res.error || !res.data || !res.data.length) { console.error("approve open shift failed:", res.error); showT("Couldn't approve — refresh and try again","error"); return; }
  applyLocalScheduleChange(s.workDate, null, s.claimedBy, s.shift);
  syncScheduleCellByDate(s.workDate, s.claimedBy, s.shift);
  markWeekEdited(s.workDate);
  setOpens(function(p){return p.map(function(o){return o.id===s.id?{...o,status:"filled"}:o;});});
  showT("Open shift approved");
  writeAudit("OPEN_SHIFT_APPROVED", s.claimedName+" · "+s.shift+" · "+auditDay(s.workDate), user.id);
 });
 }
 function declineOpen(id) {
 supabase.from("open_shifts").update({ status:"open", claimed_by:null, claimed_name:null }).eq("id", id).then(function(res){
  if (res.error) { console.error("decline open shift failed:", res.error); showT("Couldn't decline — check connection","error"); return; }
  setOpens(function(p){return p.map(function(s){return s.id===id?{...s,status:"open",claimedBy:null,claimedName:""}:s;});});
 });
 }
 function removeOpen(id) {
 supabase.from("open_shifts").delete().eq("id", id).then(function(res){
  if (res.error) { console.error("remove open shift failed:", res.error); showT("Couldn't remove — check connection","error"); return; }
  setOpens(function(p){return p.filter(function(s){return s.id!==id;});}); showT("Open shift removed","info");
 });
 }
 // Admin filled it from "See who's free" (assignShift already wrote the schedule).
 function fillOpen(s, e) {
 setOpens(function(p){return p.map(function(o){return o.id===s.id?{...o,status:"filled",claimedBy:e.id,claimedName:e.name}:o;});});
 supabase.from("open_shifts").update({ status:"filled", claimed_by:e.id, claimed_name:e.name }).eq("id", s.id).then(function(res){
  if (res.error) { console.error("fill open shift failed:", res.error); showT("Assigned, but the open shift didn't update — check connection","error"); }
 });
 }

 async function submitCallin() {
 var myEmp=emps.find(function(e){return e.id===user.eid;});
 var res = await supabase.from("callins").insert({
  property_id: user.property_id, employee_id: user.eid, work_date: isoDate(new Date()),
  reason_type: callType, note: sanitize(callNote), status: "pending",
 }).select().single();
 if (res.error || !res.data) { console.error("call-in submit failed:", res.error); showT("Couldn't submit notice — check connection","error"); return; }
 setCallins(function(p){return p.concat([{id:res.data.id,eid:user.eid,ename:(myEmp&&myEmp.name)||user.name,type:callType,note:sanitize(callNote),ts:Date.now(),status:"pending",workDate:res.data.work_date}]);});
 setCallNote(""); showT(tr("Attendance notice submitted"));
 writeAudit("CALL_IN", callType, user.id);
 }
 // ── Find Coverage ───────────────────────────────────────
 // For a call-in: find the caller's shift that day, then rank who could take
 // it. Eligible = not already working that day, available that day (and for
 // that shift, if they've limited shifts), not on approved time off, and the
 // shift keeps them at or under their weekly max. Fewest hours first.
 async function openCoverage(c) {
  if (cover && cover.id === c.id) { setCover(null); return; }
  var date = c.workDate;
  setCover({ id:c.id, state:"loading" });
  var off = weekOffForDate(date);
  var ws = getWeekStart(off); var we = new Date(ws); we.setDate(we.getDate()+6);
  var res = await supabase.from("schedule_entries").select("employee_id, work_date, shift_id")
   .eq("property_id", user.property_id).gte("work_date", isoDate(ws)).lte("work_date", isoDate(we));
  if (res.error) { console.error("coverage lookup failed:", res.error); setCover({ id:c.id, state:"error", msg:"Couldn't load the schedule. Check your connection." }); return; }
  var rows = res.data || [];
  var mine = rows.find(function(x){ return x.work_date===date && Number(x.employee_id)===c.eid; });
  var dayName = DAYS[(new Date(date+"T00:00:00").getDay()+6)%7];
  if (!mine) { setCover({ id:c.id, state:"noshift", date:date, day:dayName }); return; }
  var shiftId = mine.shift_id;
  var need = shiftHours(shiftId, shiftDefs);
  var hours = {}; var workingThatDay = {};
  rows.forEach(function(x){
   var id = Number(x.employee_id);
   hours[id] = (hours[id]||0) + shiftHours(x.shift_id, shiftDefs);
   if (x.work_date===date) workingThatDay[id] = true;
  });
  var picks = [], others = [];
  emps.forEach(function(e){
   if (e.id===c.eid || workingThatDay[e.id]) return;
   var h = hours[e.id]||0;
   var why = null;
   if (onPtoOn(e.id, date)) why = "Time off";
   else if (e.avail.indexOf(dayName) < 0) why = "Not available "+dayName;
   else if (e.shiftAvail && e.shiftAvail[dayName] && e.shiftAvail[dayName].length && e.shiftAvail[dayName].indexOf(shiftId) < 0) why = "Not for this shift";
   else if (h + need > (e.max||40)) why = "Would go over "+(e.max||40)+"h";
   (why ? others : picks).push({ emp:e, hours:h, why:why });
  });
  picks.sort(function(a,b){ return a.hours - b.hours; });
  setCover({ id:c.id, state:"ready", date:date, day:dayName, shift:shiftId, need:need, picks:picks, others:others });
 }
 function assignCoverage(c, e) {
  var cv = cover; if (!cv || cv.state!=="ready") return;
  applyLocalScheduleChange(cv.date, c.eid, e.id, cv.shift);
  moveOverrideByDate(cv.date, c.eid, e.id);
  syncScheduleCellDeleteByDate(cv.date, c.eid);
  syncScheduleCellByDate(cv.date, e.id, cv.shift);
  markWeekEdited(cv.date);
  if (c.status!=="acknowledged") ackCallin(c.id);
  writeAudit("COVERAGE_ASSIGNED", e.name+" covers "+empName(c.eid, c.ename)+" · "+cv.shift+" · "+auditDay(cv.date), user.id);
  setCover(null);
  showT(e.name.split(" ")[0]+" is covering "+cv.day+"'s "+cv.shift);
 }
 function postCoverageAsOpen(c) {
  var cv = cover; if (!cv || cv.state!=="ready") return;
  var myEmp = emps.find(function(e){return e.id===user.eid;});
  supabase.from("open_shifts").insert({
   property_id:user.property_id, work_date:cv.date, shift_id:cv.shift,
   note:"Covering for "+empName(c.eid, c.ename), posted_name:(myEmp&&myEmp.name)||user.name,
  }).select().single().then(function(res){
   if (res.error || !res.data) { console.error("post coverage open shift failed:", res.error); showT("Couldn't post — check connection","error"); return; }
   applyLocalScheduleChange(cv.date, c.eid, null, null);
   syncScheduleCellDeleteByDate(cv.date, c.eid);
   markWeekEdited(cv.date);
   setOpens(function(p){ return p.concat([mapOpenShift(res.data)]).sort(function(a,b){ return a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : 0; }); });
   if (c.status!=="acknowledged") ackCallin(c.id);
   writeAudit("OPEN_SHIFT_POSTED", cv.shift+" · "+auditDay(cv.date)+" · covering for "+empName(c.eid, c.ename), user.id);
   setCover(null);
   showT("Posted as an open shift");
  });
 }
 function ackCallin(id) {
  setCallins(function(p){return p.map(function(c){return c.id===id?{...c,status:"acknowledged"}:c;});});
  supabase.from("callins").update({ status: "acknowledged" }).eq("id", id).then(function(res){
   if (res.error) console.error("callin ack sync failed:", res.error);
  });
 }

 function overrule(c) { setOverruled(function(p){return p.concat([c]);}); showT("Conflict overruled","info"); }

 function clearWeek() {
 if (isPastWeek) { showT("Past schedules are locked","error"); return; }
 setSched(function(p) {
 var n = {...p};
 var cleared = {};
 DAYS.forEach(function(d){ cleared[d] = {}; });
 n[weekOff] = cleared;
 return n;
 });
 markWeekEdited();
 showT("Week cleared - start fresh!", "info");
 var weekStart = getWeekStart(weekOff);
 var weekEnd = new Date(weekStart); weekEnd.setDate(weekStart.getDate()+6);
 supabase.from("schedule_entries").delete()
  .eq("property_id", user.property_id).gte("work_date", isoDate(weekStart)).lte("work_date", isoDate(weekEnd))
  .then(function(res){ if (res.error) console.error("clear week sync failed:", res.error); });
 }

 // ── Schedule templates ─────────────────────────────────
 // A template is a week's pattern by day name: { Mon: { "<employee id>": "<shift id>" } }.
 // Applying one never touches other weeks, skips anyone on approved time off,
 // and skips people or shift types that no longer exist.
 function loadTemplates() {
  supabase.from("schedule_templates").select("*").eq("property_id", user.property_id).order("created_at", { ascending:true })
   .then(function(res){
    if (res.error) { console.error("load templates failed:", res.error); setTemplates([]); showT("Couldn't load templates","error"); return; }
    setTemplates(res.data || []);
   });
 }
 function saveTemplate() {
  var name = sanitize(tplName).trim().slice(0, 60);
  if (!name) { showT("Name the template first","error"); return; }
  var pattern = {}; var count = 0;
  DAYS.forEach(function(d){ var day = weekSched[d] || {}; pattern[d] = {}; Object.keys(day).forEach(function(eid){ if (day[eid]) { pattern[d][eid] = day[eid]; count++; } }); });
  if (count === 0) { showT("This week has no shifts to save","error"); return; }
  supabase.from("schedule_templates").insert({ property_id:user.property_id, name:name, pattern:pattern }).select().single().then(function(res){
   if (res.error || !res.data) { console.error("save template failed:", res.error); showT("Couldn't save — check connection","error"); return; }
   setTemplates(function(p){ return (p||[]).concat([res.data]); });
   setTplName("");
   showT("Saved \""+name+"\" ("+count+" shifts)");
   writeAudit("TEMPLATE_SAVED", name+" · "+count+" shifts", user.id);
  });
 }
 function deleteTemplate(t) {
  supabase.from("schedule_templates").delete().eq("id", t.id).then(function(res){
   if (res.error) { console.error("delete template failed:", res.error); showT("Couldn't delete — check connection","error"); return; }
   setTemplates(function(p){ return (p||[]).filter(function(x){ return x.id!==t.id; }); });
   setTplConfirm(null);
   showT("Template deleted","info");
  });
 }
 // mode "replace" = the week becomes exactly the pattern; "fill" = only empty cells get filled.
 function applyPattern(pattern, mode, label) {
  if (isPastWeek) { showT("Past schedules are locked","error"); return; }
  var gen = {}; var added = []; var skippedPto = 0, skippedGone = 0;
  DAYS.forEach(function(d){ gen[d] = mode==="replace" ? {} : {...(weekSched[d]||{})}; });
  DAYS.forEach(function(d){
   var day = (pattern && pattern[d]) || {};
   var date = dayToISODate(weekOff, d);
   Object.keys(day).forEach(function(k){
    var eid = Number(k); var sh = day[k];
    if (!emps.some(function(e){ return e.id===eid; }) || !shiftDefs.some(function(x){ return x.id===sh; })) { skippedGone++; return; }
    if (onPtoOn(eid, date)) { skippedPto++; return; }
    if (mode==="fill" && gen[d][eid]) return;
    gen[d][eid] = sh;
    added.push({ property_id:user.property_id, work_date:date, employee_id:eid, shift_id:sh });
   });
  });
  setSched(function(p){ var n={...p}; n[weekOff]=gen; return n; });
  markWeekEdited();
  setTplConfirm(null);
  var ws = getWeekStart(weekOff); var we = new Date(ws); we.setDate(ws.getDate()+6);
  function saveRows() {
   if (!added.length) return;
   supabase.from("schedule_entries").upsert(added, { onConflict:"property_id,work_date,employee_id" }).then(function(res){
    if (res.error) { console.error("apply template save failed:", res.error); showT("Applied here, but the server save failed","error"); }
   });
  }
  if (mode==="replace") {
   supabase.from("schedule_entries").delete().eq("property_id", user.property_id).gte("work_date", isoDate(ws)).lte("work_date", isoDate(we))
    .then(function(res){ if (res.error) { console.error("apply template clear failed:", res.error); showT("Couldn't replace the week — check connection","error"); return; } saveRows(); });
  } else saveRows();
  var notes = [];
  if (skippedPto) notes.push(skippedPto+" skipped for time off");
  if (skippedGone) notes.push(skippedGone+" skipped (person or shift type removed)");
  showT(label+": "+added.length+" shift"+(added.length===1?"":"s")+(mode==="fill"?" added":" placed")+(notes.length ? " · "+notes.join(", ") : ""));
  writeAudit("TEMPLATE_APPLIED", label+" · "+(mode==="fill"?"filled gaps":"replaced week")+" · week of "+auditDay(isoDate(ws)), user.id);
 }
 function copyLastWeek(mode) {
  var ws = getWeekStart(weekOff-1); var we = new Date(ws); we.setDate(ws.getDate()+6);
  supabase.from("schedule_entries").select("employee_id, work_date, shift_id").eq("property_id", user.property_id)
   .gte("work_date", isoDate(ws)).lte("work_date", isoDate(we)).then(function(res){
    if (res.error) { console.error("copy last week failed:", res.error); showT("Couldn't load last week — check connection","error"); return; }
    if (!res.data || !res.data.length) { showT("Last week has no shifts to copy","info"); return; }
    var pattern = {}; DAYS.forEach(function(d){ pattern[d] = {}; });
    res.data.forEach(function(x){ var d = DAYS[(new Date(x.work_date+"T00:00:00").getDay()+6)%7]; pattern[d][x.employee_id] = x.shift_id; });
    applyPattern(pattern, mode, "Last week");
   });
 }

 // Picks shifts for one employee across the week, respecting availability, PTO,
 // per-day shift restrictions, and max weekly hours. Shared by the bulk
 // Auto-Generate button and the per-employee "click their tag" fill.
 function pickShiftsForEmployee(emp, ptoBlockedDays) {
  var result = {};
  var hoursUsed = 0;
  var shiftCycle = shiftDefs.map(function(s){ return s.id; });
  DAYS.forEach(function(d) {
   if (ptoBlockedDays && ptoBlockedDays[d]) return; // approved PTO — never override
   if (emp.avail.indexOf(d) < 0) return; // not available this day
   var allowedShiftIds = (emp.shiftAvail && emp.shiftAvail[d] && emp.shiftAvail[d].length > 0)
    ? shiftCycle.filter(function(sid){ return emp.shiftAvail[d].indexOf(sid) >= 0; })
    : shiftCycle;
   if (allowedShiftIds.length === 0) return;
   var fitting = allowedShiftIds.filter(function(sid){ return hoursUsed + shiftHours(sid, shiftDefs) <= emp.max; });
   if (fitting.length === 0) return;
   var chosen = fitting[Math.floor(Math.random() * fitting.length)];
   result[d] = chosen;
   hoursUsed += shiftHours(chosen, shiftDefs);
  });
  return result;
 }

 function autoGenerate() {
 if (isPastWeek) { showT("Past schedules are locked","error"); return; }

 // Build a set of employee IDs who have approved PTO overlapping this week
 var weekStart = getWeekStart(weekOff);
 var ptoBlocked = {}; // { empId: { Mon: true, Tue: true, ... } }

 ptos.forEach(function(req) {
 if (req.status !== "approved") return;
 var start = new Date(req.startDate);
 var end = new Date(req.endDate || req.startDate);
 // Check each day of the current week
 DAYS.forEach(function(d, di) {
 var dayDate = new Date(weekStart);
 dayDate.setDate(weekStart.getDate() + di);
 // Compare dates as strings yyyy-mm-dd
 var y = dayDate.getFullYear();
 var m = String(dayDate.getMonth()+1).padStart(2,"0");
 var dd = String(dayDate.getDate()).padStart(2,"0");
 var dateStr = y+"-"+m+"-"+dd;
 var startStr = req.startDate;
 var endStr = req.endDate || req.startDate;
 if (dateStr >= startStr && dateStr <= endStr) {
 if (!ptoBlocked[req.eid]) ptoBlocked[req.eid] = {};
 ptoBlocked[req.eid][d] = true;
 }
 });
 });

 var gen = {};
 DAYS.forEach(function(d){ gen[d] = {}; });
 var skipped = [];

 emps.forEach(function(emp) {
 var picks = pickShiftsForEmployee(emp, ptoBlocked[emp.id]);
 if (Object.keys(picks).length === 0 && ptoBlocked[emp.id]) {
  if (skipped.indexOf(emp.name) < 0) skipped.push(emp.name);
 }
 DAYS.forEach(function(d) {
  if (ptoBlocked[emp.id] && ptoBlocked[emp.id][d] && skipped.indexOf(emp.name) < 0) skipped.push(emp.name);
  if (picks[d]) gen[d][emp.id] = picks[d];
 });
 });

 // Proactive insights after generate
 var insights = [];
 emps.forEach(function(e){
  var hrs = (function(){ var t=0; ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].forEach(function(d){ var sh=gen[d]&&gen[d][e.id]; if(sh) t+=shiftHours(sh,shiftDefs); }); return Math.round(t*10)/10; })();
  if (hrs >= e.max) insights.push(e.name.split(" ")[0]+" at max hours ("+hrs+"h)");
  else if (hrs >= e.max-8) insights.push(e.name.split(" ")[0]+" near max ("+hrs+"/"+e.max+"h)");
 });
 DAYS.forEach(function(d){
  var cnt = Object.keys(gen[d]||{}).length;
  if (cnt===0) insights.push(d+" has nobody scheduled");
  else if (cnt===1) insights.push(d+" only has 1 person");
 });
 var unscheduled = emps.filter(function(e){ return DAYS.some(function(d){return e.avail.indexOf(d)>=0;}) && !DAYS.some(function(d){return gen[d]&&gen[d][e.id];}); });
 if (unscheduled.length>0) insights.push(unscheduled.length+" available employee"+(unscheduled.length>1?"s":"")+" not scheduled");

 setSched(function(p) { var n={...p}; n[weekOff]=gen; return n; });

 var genWeekStart = getWeekStart(weekOff);
 var genWeekEnd = new Date(genWeekStart); genWeekEnd.setDate(genWeekStart.getDate()+6);
 var genRows = [];
 DAYS.forEach(function(d){
  Object.keys(gen[d]).forEach(function(empId){
   genRows.push({ property_id: user.property_id, work_date: dayToISODate(weekOff, d), employee_id: Number(empId), shift_id: gen[d][empId] });
  });
 });
 supabase.from("schedule_entries").delete()
  .eq("property_id", user.property_id).gte("work_date", isoDate(genWeekStart)).lte("work_date", isoDate(genWeekEnd))
  .then(function(delRes){
   if (delRes.error) { console.error("autoGenerate clear failed:", delRes.error); return; }
   if (genRows.length === 0) return;
   supabase.from("schedule_entries").insert(genRows).then(function(insRes){
    if (insRes.error) { console.error("autoGenerate save failed:", insRes.error); showT("Generated locally, but the server save failed","error"); }
   });
  });

 markWeekEdited();
 var base = skipped.length>0 ? "Generated! PTO excluded: "+skipped.join(", ") : "Schedule generated!";
 if (insights.length>0) {
  showT(base+" | "+insights[0]+(insights.length>1?" (+"+(insights.length-1)+" more)":""), "info");
 } else {
  showT(base+" No conflicts detected.");
 }
 }

 // Fills one employee's whole week using the same availability/PTO/max-hours
 // logic as Auto-Generate, without touching anyone else's shifts. Used when a
 // manager is building the schedule day-by-day and clicks a consistent
 // employee's tag instead of assigning each shift by hand.
 function fillEmployeeWeek(emp) {
  if (isPastWeek) { showT("Past schedules are locked","error"); return; }

  var weekStart = getWeekStart(weekOff);
  var ptoBlockedDays = {};
  ptos.forEach(function(req) {
   if (req.status !== "approved" || req.eid !== emp.id) return;
   var startStr = req.startDate;
   var endStr = req.endDate || req.startDate;
   DAYS.forEach(function(d, di) {
    var dayDate = new Date(weekStart);
    dayDate.setDate(weekStart.getDate() + di);
    var dateStr = isoDate(dayDate);
    if (dateStr >= startStr && dateStr <= endStr) ptoBlockedDays[d] = true;
   });
  });

  var picks = pickShiftsForEmployee(emp, ptoBlockedDays);

  setSched(function(p) {
   var n = {...p};
   var wk = {...(n[weekOff]||{})};
   DAYS.forEach(function(d) {
    var dayObj = {...(wk[d]||{})};
    if (picks[d]) dayObj[emp.id] = picks[d]; else delete dayObj[emp.id];
    wk[d] = dayObj;
   });
   n[weekOff] = wk;
   return n;
  });

  DAYS.forEach(function(d) {
   var prev = weekSched[d] && weekSched[d][emp.id];
   if (picks[d] && prev && prev !== picks[d] && shiftOverrides[overrideKey(weekOff, d, emp.id)]) clearOverrideByDate(dayToISODate(weekOff, d), emp.id);
   if (picks[d]) syncScheduleCell(weekOff, d, emp.id, picks[d]);
   else syncScheduleCellDelete(weekOff, d, emp.id);
  });

  markWeekEdited();
  var filledCount = Object.keys(picks).length;
  if (filledCount === 0) showT(emp.name+" has no available days this week (PTO or unavailability)","info");
  else showT(emp.name+"'s week filled ("+filledCount+" day"+(filledCount>1?"s":"")+")");
 }
 function restore(c) { setOverruled(function(p){return p.filter(function(x){return x!==c;});}); showT("Conflict restored","info"); }

  var ADMIN_TABS = [
    {id:"schedule",   label:"Schedule"},
    {id:"myschedule", label:"My Schedule"},
    {id:"employees",  label:"Employees"},
    {id:"depts",      label:"Departments"},
    {id:"openShifts", label:"Open Shifts"},
    {id:"requests",   label:"Requests" + (pendingAll ? " ("+pendingAll+")" : "")},
    timeClockOn ? {id:"timeclock",  label:"Time Clock"} : null,
    {id:"shifts",     label:"Shift Types"},
    {id:"chat",       label:"Team Chat"},
    // AI tab hidden until it calls Claude from a server function; from the
    // browser it has no key and every message fails. Code below is kept.
    // {id:"ai",         label:"AI"},
    {id:"settings",   label:"Settings"},
  ].filter(Boolean);
  // Bottom bar shows the first 4; the rest live under More. Time off, swaps
  // and call-ins share one Requests tab (sub-tabs below) so the things people
  // do weekly sit in the bar instead of behind More.
  var EMP_TABS = [
    {id:"myschedule",label:tr("Schedule")},
    {id:"myrequests",label:tr("Requests")},
    {id:"today",     label:tr("Who's Working")},
    {id:"chat",      label:tr("Chat")},
    timeClockOn ? {id:"clockin", label:tr("Clock In")} : null,
    {id:"openShifts",label:tr("Open Shifts")},
    {id:"settings",  label:tr("Settings")},
  ].filter(Boolean);
 // A tab marked { beta:"<feature id>" } shows only while that beta feature is on.
 var TABS = (isAdmin ? ADMIN_TABS : EMP_TABS).filter(function(t){ return !t.beta || isBetaOn(t.beta); });
  // iOS-style tab change: the page slides toward the tab you picked.
  // Falls back to an instant switch where the browser lacks View Transitions
  // or the person has Reduce Motion turned on.
  function goTab(id, also) {
    if (!isAdmin && (id==="timeoff" || id==="swap" || id==="callin")) { var sub = id; id = "myrequests"; var prevAlso = also; also = function(){ setReqSub(sub); if (prevAlso) prevAlso(); }; }
    function apply() { setTab(id); if (also) also(); }
    if (id === tab) { apply(); return; }
    var order = TABS.map(function(t){ return t.id; });
    var from = order.indexOf(tab), to = order.indexOf(id);
    var dir = (from < 0 || to < 0) ? "fade" : (to > from ? "forward" : "back");
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!document.startViewTransition || reduce) { apply(); return; }
    document.documentElement.dataset.navDir = dir;
    var vt = document.startViewTransition(function(){ flushSync(apply); });
    vt.finished.finally(function(){ delete document.documentElement.dataset.navDir; });
  }
  var TAB_ICONS = {myrequests:"clipboard",schedule:"calendar",employees:"users",depts:"building",openShifts:"plusSquare",requests:"clipboard",timeclock:"clock",shifts:"list",chat:"message",ai:"terminal",myschedule:"calendarCheck",today:"eye",timeoff:"sun",swap:"swap",callin:"phone",clockin:"login",settings:"sliders"};

 if (resetHash) return (
  <ResetFromLink tokenHash={resetHash}
   onDone={function(){ try { window.history.replaceState(null, "", window.location.pathname); } catch(e) {} setResetHash(null); setPwGate(null); showT("Password saved — you're signed in"); }}
   onStartOver={function(){ try { window.history.replaceState(null, "", window.location.pathname); } catch(e) {} setResetHash(null); setPwGate(null); supabase.auth.signOut(); }} />
 );
 if (authLoading) return (
  <div style={{ minHeight:"100vh", display:"flex", alignItems:"center", justifyContent:"center", background:"var(--xF8F6F3)", color:"var(--x8A8478)", fontFamily:"var(--font-ui)", fontSize:14 }}>
   Loading…
  </div>
 );
 if (!user) return <Welcome onLogin={handleLogin} onSignup={handleSignup} accounts={accounts} authError={authError} />;
 if (pwGate) return (
  <SetPasswordScreen reason={pwGate} name={user.name}
   onDone={function(){ writeAudit("PASSWORD_CHANGED", pwGate === "recovery" ? "reset link" : "replaced temporary", user.id); setPwGate(null); showT("Password saved"); }}
   onSignOut={function(){ supabase.auth.signOut(); }} />
 );

 // ── UI upgrade helpers ─────────────────────────────────
 var MONO = "'IBM Plex Mono',ui-monospace,monospace";
 var DAY_NAMES_SUN = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
 var todayName = DAY_NAMES_SUN[new Date().getDay()];
 function hrsOf(t) { if (!t || typeof t !== "string" || t.indexOf(":") < 0) return null; var p = t.split(":"); return Number(p[0]) + Number(p[1]||0)/60; }
 function shortT(t) { var h = hrsOf(t); if (h === null) return ""; var hh = Math.floor(h), mm = Math.round((h-hh)*60); var ap = hh >= 12 && hh < 24 ? "p" : "a"; var h12 = hh % 12 || 12; return h12 + (mm ? ":" + String(mm).padStart(2,"0") : "") + ap; }
 function shiftTimesFor(day, eid, shiftId) {
  var def = shiftDefs.find(function(d){ return d.id === shiftId; });
  var ov = shiftOverrides[overrideKey(weekOff, day, eid)];
  return { start: ov ? ov.start : (def ? def.start : null), end: ov ? ov.end : (def ? def.end : null), label: def ? def.label : String(shiftId).split(" ")[0] };
 }
 function onPtoOn(eid, iso) { return ptos.some(function(p){ return p.eid === eid && p.status === "approved" && iso >= p.startDate && iso <= (p.endDate || p.startDate); }); }
 function scopedEmps() { return emps.filter(function(e){ return deptFilter === "all" || e.dept === deptFilter; }); }
 var BUCKET_LABEL = { am:"AM", mid:"Mid", pm:"PM" };
 function computeGaps() {
  if (isPastWeek) return [];
  var vEmps = scopedEmps(); var out = [];
  orderedDays().forEach(function(d){
   var v = dailyVol[dayToISODate(weekOff, d)];
   var need = suggestCover(v, volThresholds);
   if (!need) return;
   var have = coverageForDay(vEmps, weekSched[d] || {}, shiftDefs);
   ["am","mid","pm"].forEach(function(b){ if (have[b] < need[b]) out.push({ day:d, bucket:b, need:need[b], have:have[b], vol:v }); });
  });
  return out;
 }
 function candidateFor(day, bucket) {
  var def = shiftDefs.find(function(s){ return shiftBucket(s.id, shiftDefs) === bucket; });
  if (!def) return { emp:null, shiftId:null };
  var iso = dayToISODate(weekOff, day);
  var pool = scopedEmps().filter(function(e){
   if (weekSched[day] && weekSched[day][e.id]) return false;
   if ((e.avail || []).indexOf(day) < 0) return false;
   if (onPtoOn(e.id, iso)) return false;
   return weekHours(e.id, weekSched, shiftDefs) + shiftHours(def.id, shiftDefs) <= (e.max || 40);
  });
  pool.sort(function(a, b){ return weekHours(a.id, weekSched, shiftDefs) - weekHours(b.id, weekSched, shiftDefs); });
  return { emp: pool[0] || null, shiftId: def.id, def: def };
 }
 function volInput(dateStr, field, label, w) {
  var v = (dailyVol[dateStr] || {})[field];
  var has = !(v === null || v === undefined || v === "");
  return <input className="vol-in mono" type="number" inputMode="numeric" min={0} max={field === "occupancy" ? 100 : undefined} aria-label={label} disabled={isPastWeek}
    key={dateStr + field + (has ? v : "")} defaultValue={has ? v : ""} placeholder="—"
    onBlur={function(ev){ var nv = ev.target.value; if (String(nv) !== String(has ? v : "")) saveVolume(dateStr, field, nv); }}
    onKeyDown={function(ev){ if (ev.key === "Enter") ev.target.blur(); }}
    style={{ width:w || "100%", height:28, boxSizing:"border-box", padding:"0 4px", background:T.bg, border:"1px "+(has ? "solid " : "dashed ")+T.border, borderRadius:4, color:T.text, fontSize:12, textAlign:"center", outline:"none" }} />;
 }
 function Avatar(props) {
  var e = props.emp; var sz = props.size || 26;
  return <span aria-hidden="true" style={{ width:sz, height:sz, borderRadius:"50%", background:colorFor(e.id), color:"white", fontSize:Math.round(sz*0.38), fontWeight:700, display:"inline-flex", alignItems:"center", justifyContent:"center", flexShrink:0, border:props.ring ? "2px solid "+T.surface : "none", marginLeft:props.overlap ? -8 : 0 }}>{initials(e.name)}</span>;
 }
 function GapCard(props) {
  var g = props.gap; var c = candidateFor(g.day, g.bucket);
  var t = c.def ? shortT(c.def.start) + "–" + shortT(c.def.end) : "";
  var vol = g.vol || {};
  return (
   <div style={{ border:"1px solid "+T.border, borderRadius:8, background:T.surface }}>
    <div style={{ padding:"12px 14px" }}>
     <div style={{ display:"flex", alignItems:"center", gap:8 }}><span style={{ width:6, height:6, background:T.accent, flexShrink:0 }} /><span style={{ fontSize:13, fontWeight:700, color:T.text }}>{g.day} {BUCKET_LABEL[g.bucket]} is {g.need - g.have} short</span></div>
     <div style={{ fontFamily:MONO, fontSize:11, color:T.muted, marginTop:4 }}>{t.toUpperCase()}{t ? " · " : ""}{g.have} OF {g.need}{g.bucket === "pm" && vol.arrivals ? " · " + vol.arrivals + " ARRIVALS" : ""}{g.bucket !== "pm" && vol.departures ? " · " + vol.departures + " DUE OUT" : ""}</div>
    </div>
    {c.emp ? (
     <div style={{ display:"flex", alignItems:"center", gap:10, padding:"10px 14px", borderTop:"1px solid "+T.border }}>
      <Avatar emp={c.emp} />
      <div style={{ flex:1, minWidth:0 }}><div style={{ fontSize:13, fontWeight:600, color:T.text, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{c.emp.name}</div><div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>AVAILABLE · {weekHours(c.emp.id, weekSched, shiftDefs)}/{c.emp.max}H</div></div>
      <button onClick={function(){ assignShift(g.day, c.emp.id, c.shiftId); }} style={{ ...BTN, padding:"8px 12px", fontSize:12, minHeight:36 }}>Assign</button>
     </div>
    ) : (
     <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", gap:10, padding:"10px 14px", borderTop:"1px solid "+T.border }}>
      <span style={{ fontSize:12, color:T.faint }}>No one available fits.</span>
      <button onClick={function(){ goTab("openShifts"); }} style={{ ...GBTN, padding:"8px 12px", fontSize:12, color:T.text, minHeight:36 }}>Post open shift</button>
     </div>
    )}
   </div>
  );
 }
 function NeedsYou() {
  var gaps = computeGaps();
  var pPto = curPtos.filter(function(r){ return r.status === "pending"; });
  var pSwap = curSwaps.filter(function(r){ return r.status === "pending"; });
  var total = gaps.length + pPto.length + pSwap.length;
  return (
   <aside aria-label="Needs you" style={{ flex:"1 1 300px", minWidth:0, display:"flex", flexDirection:"column", gap:12, marginBottom:16 }}>
    <div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>NEEDS YOU · {total}</div>
    {total === 0 && <div style={{ border:"1px solid "+T.border, borderRadius:8, padding:"14px", fontSize:13, color:T.muted, background:T.surface }}>All covered. No requests waiting.</div>}
    {gaps.slice(0, 4).map(function(g){ return <GapCard key={g.day+g.bucket} gap={g} />; })}
    {gaps.length > 4 && <div style={{ fontSize:12, color:T.faint }}>+{gaps.length - 4} more short shifts this week</div>}
    {(pPto.length > 0 || pSwap.length > 0) && (
     <div style={{ border:"1px solid "+T.border, borderRadius:8, background:T.surface }}>
      {pPto.slice(0, 3).map(function(req, i){
       var e = emps.find(function(x){ return x.id === req.eid; });
       return (
        <div key={"p"+req.id} style={{ padding:"12px 14px", borderTop:i ? "1px solid "+T.border : "none" }}>
         <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          {e && <Avatar emp={e} />}
          <div style={{ flex:1, minWidth:0 }}><div style={{ fontSize:13, fontWeight:600, color:T.text }}>{(e ? e.name.split(" ")[0] : req.ename) + " · time off"}</div><div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>{(fmtReqDate(req.startDate) + (req.endDate && req.endDate !== req.startDate ? " – " + fmtReqDate(req.endDate) : "")).toUpperCase()} · {String(req.type||"").toUpperCase()}</div></div>
         </div>
         <div style={{ display:"grid", gridTemplateColumns:"repeat(2, minmax(0, 1fr))", gap:8, marginTop:10 }}>
          <button onClick={function(){ setPTOStatus(req.id, "approved"); }} style={{ ...BTN, background:T.text, color:T.bg, fontSize:12, minHeight:36 }}>Approve</button>
          <button onClick={function(){ setPTOStatus(req.id, "rejected"); }} style={{ ...GBTN, fontSize:12, minHeight:36 }}>Deny</button>
         </div>
        </div>
       );
      })}
      {pSwap.slice(0, 3).map(function(req, i){
       var e = emps.find(function(x){ return x.id === req.fromId; });
       return (
        <div key={"s"+req.id} style={{ display:"flex", alignItems:"center", gap:10, padding:"12px 14px", borderTop:(i || pPto.length) ? "1px solid "+T.border : "none" }}>
         {e && <Avatar emp={e} />}
         <div style={{ flex:1, minWidth:0 }}><div style={{ fontSize:13, fontWeight:600, color:T.text }}>{empName(req.fromId, req.from).split(" ")[0]} → {empName(req.toId, req.to).split(" ")[0]} · swap</div><div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>{String(req.day||"").toUpperCase()} · {String(getShiftLabel(req.shift, shiftDefs)||req.shift||"").toUpperCase()}</div></div>
         <button onClick={function(){ approveSwap(req); }} style={{ ...GBTN, padding:"8px 10px", fontSize:12, color:T.text, minHeight:36 }}>Approve</button>
        </div>
       );
      })}
      {(pPto.length > 3 || pSwap.length > 3) && <button onClick={function(){ goTab("requests"); }} style={{ width:"100%", padding:"12px", background:"transparent", border:"none", borderTop:"1px solid "+T.border, color:T.accent, fontSize:12, fontWeight:600, cursor:"pointer", fontFamily:"inherit" }}>See all requests</button>}
     </div>
    )}
   </aside>
  );
 }

 var tz = getTZ();

 return (
 <div style={{ minHeight:"100vh", background:T.bg, fontFamily:"var(--font-ui)", color:T.text }}>
       <meta httpEquiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.gstatic.com https://api.anthropic.com;" />
      <style>{`
 @import url('https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700;800&family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,500;12..96,600;12..96,700;12..96,800&family=IBM+Plex+Mono:wght@400;500;600&display=swap');
 .mono { font-family:'IBM Plex Mono',ui-monospace,monospace; font-variant-numeric:tabular-nums; }
 .vol-in::-webkit-outer-spin-button, .vol-in::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
 .vol-in { -moz-appearance:textfield; appearance:textfield; }
 * { box-sizing:border-box; margin:0; padding:0; }
 ::-webkit-scrollbar { width:4px; height:4px; }
 ::-webkit-scrollbar-thumb { background:var(--xCBD5E1); border-radius:4px; }
 @keyframes bounce { 0%,100%{transform:translateY(0)} 50%{transform:translateY(-4px)} }
 @keyframes fadeIn { from{opacity:0;transform:translateY(6px)} to{opacity:1;transform:translateY(0)} }
 @keyframes sIn { from{opacity:0;transform:translateY(-10px)} to{opacity:1;transform:translateY(0)} }
 @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.4} }
 /* Tab changes (View Transitions): iOS-like push, ~280ms on Apple's ease curve */
 html[data-nav-dir] .main-pad { view-transition-name:tab-page; }
 html[data-nav-dir] .tab-indicator { view-transition-name:tab-indicator; }
 ::view-transition-old(root), ::view-transition-new(root) { animation:none; }
 ::view-transition-group(tab-page) { animation-duration:280ms; animation-timing-function:cubic-bezier(0.32,0.72,0,1); }
 ::view-transition-old(tab-page), ::view-transition-new(tab-page) { animation-duration:280ms; animation-timing-function:cubic-bezier(0.32,0.72,0,1); animation-fill-mode:both; }
 html[data-nav-dir="forward"]::view-transition-old(tab-page) { animation-name:srOutLeft; }
 html[data-nav-dir="forward"]::view-transition-new(tab-page) { animation-name:srInRight; }
 html[data-nav-dir="back"]::view-transition-old(tab-page) { animation-name:srOutRight; }
 html[data-nav-dir="back"]::view-transition-new(tab-page) { animation-name:srInLeft; }
 html[data-nav-dir="fade"]::view-transition-old(tab-page) { animation-name:srFadeOut; }
 html[data-nav-dir="fade"]::view-transition-new(tab-page) { animation-name:srFadeIn; }
 ::view-transition-group(tab-indicator) { animation-duration:320ms; animation-timing-function:cubic-bezier(0.32,0.72,0,1); }
 @keyframes srInRight { from{transform:translateX(28%);opacity:0} to{transform:translateX(0);opacity:1} }
 @keyframes srOutLeft { from{transform:translateX(0);opacity:1} to{transform:translateX(-12%);opacity:0} }
 @keyframes srInLeft { from{transform:translateX(-28%);opacity:0} to{transform:translateX(0);opacity:1} }
 @keyframes srOutRight { from{transform:translateX(0);opacity:1} to{transform:translateX(12%);opacity:0} }
 @keyframes srFadeIn { from{opacity:0} to{opacity:1} }
 @keyframes srFadeOut { from{opacity:1} to{opacity:0} }
 /* Page sections rise in, one after another, when a tab opens */
 .main-pad > div > * { animation:srRise 380ms cubic-bezier(0.32,0.72,0,1) backwards; }
 .main-pad > div > *:nth-child(2) { animation-delay:40ms; }
 .main-pad > div > *:nth-child(3) { animation-delay:80ms; }
 .main-pad > div > *:nth-child(4) { animation-delay:120ms; }
 .main-pad > div > *:nth-child(5) { animation-delay:160ms; }
 .main-pad > div > *:nth-child(6) { animation-delay:200ms; }
 .main-pad > div > *:nth-child(7) { animation-delay:240ms; }
 .main-pad > div > *:nth-child(n+8) { animation-delay:280ms; }
 @keyframes srRise { from{opacity:0;transform:translateY(10px)} to{opacity:1;transform:none} }
 /* Pop-ups: a soft pop on desktop, an iOS bottom sheet on phones */
 .sr-backdrop { animation:srFadeIn 220ms ease both; }
 .sr-sheet { animation:srPopIn 320ms cubic-bezier(0.32,0.72,0,1) both; }
 .sr-up { animation:srSheetUp 400ms cubic-bezier(0.32,0.72,0,1) both; }
 @keyframes srPopIn { from{opacity:0;transform:translateY(12px) scale(0.97)} to{opacity:1;transform:none} }
 @keyframes srSheetUp { from{transform:translateY(100%)} to{transform:none} }
 /* Posted check mark */
 .sr-check { display:inline-flex; vertical-align:-3px; margin-right:6px; animation:srPopIn 360ms cubic-bezier(0.34,1.56,0.64,1) both; }
 .sr-check circle { stroke-dasharray:63; stroke-dashoffset:63; animation:srDraw 420ms cubic-bezier(0.32,0.72,0,1) 60ms forwards; }
 .sr-check path { stroke-dasharray:16; stroke-dashoffset:16; animation:srDraw 260ms cubic-bezier(0.32,0.72,0,1) 380ms forwards; }
 @keyframes srDraw { to{stroke-dashoffset:0} }
 .sr-posted-pop { animation:srPosted 600ms cubic-bezier(0.34,1.56,0.64,1); }
 .sr-posted-pop { display:inline-block; }
 @keyframes srPosted { 0%{transform:scale(1)} 40%{transform:scale(1.08)} 100%{transform:scale(1)} }
 /* Chat: a new bubble springs in from the corner it belongs to */
 .chat-in-me { animation:srBubIn 480ms cubic-bezier(0.34,1.4,0.64,1) both; transform-origin:100% 100%; }
 .chat-in-them { animation:srBubIn 480ms cubic-bezier(0.34,1.4,0.64,1) both; transform-origin:0% 100%; }
 @keyframes srBubIn { from{opacity:0;transform:translateY(22px) scale(0.72)} to{opacity:1;transform:none} }
 .chat-send { transition:transform 0.3s cubic-bezier(0.34,1.56,0.64,1), opacity 0.2s ease, background 0.2s ease !important; }
 .chat-send:active { transform:scale(0.88) !important; }
 @media (prefers-reduced-motion: reduce) { .chat-in-me, .chat-in-them { animation:none !important; } }
 @media (prefers-reduced-motion: reduce) { ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation:none !important; } .main-pad > div > *, .sr-backdrop, .sr-sheet, .sr-up, .sr-check, .sr-check circle, .sr-check path, .sr-posted-pop { animation:none !important; stroke-dashoffset:0 !important; } }
 .hv:hover { background:var(--xF1F5F9) !important; cursor:pointer; }
 .hv2:hover { background:var(--xFDF0ED) !important; cursor:pointer; }
 input:focus, select:focus, textarea:focus { border-color:var(--xC84B31) !important; box-shadow:0 0 0 3px rgba(200,75,49,0.12); outline:none; }
 button { transition: transform 0.12s cubic-bezier(0.34,1.56,0.64,1), opacity 0.12s ease, box-shadow 0.12s ease; }
 button:active { transform: scale(0.97); opacity:0.8; }
 .tab-btn { transition: color 0.18s ease, border-color 0.18s ease, transform 0.12s cubic-bezier(0.34,1.56,0.64,1) !important; }
 .tab-btn:active { transform: scale(0.94) !important; }
 .press-pop:active { transform: scale(0.95) !important; }
 .sidebar { display:flex !important; }
 .mobile-nav { display:none !important; }
 .mobile-bottom { display:none !important; }
 .nm-short { display:none; }
 .ph-only, .ph-flex { display:none !important; }
 .dtop-bar { display:flex !important; }
 @media (max-width:680px) {
 input, select, textarea { font-size:16px !important; }
 .ph-only { display:block !important; } .ph-flex { display:flex !important; } .dk-only { display:none !important; }
 .sidebar { display:none !important; }
 .mobile-nav { display:flex !important; }
 .dtop-bar { display:none !important; }
 .main-pad { padding:12px !important; padding-bottom:calc(84px + env(safe-area-inset-bottom)) !important; overflow-x:hidden !important; }
 .mobile-bottom { display:flex !important; }
 .nm-full, .emp-sub { display:none !important; }
 .nm-short { display:inline !important; }
 .emp-cell { padding:8px 6px !important; }
 .emp-th { width:84px !important; padding:10px 6px !important; }
 .two-col { grid-template-columns:1fr !important; }
 .time-grid { grid-template-columns:1fr !important; }
 .sr-backdrop { align-items:flex-end !important; padding:0 !important; }
 .sr-sheet { max-width:none !important; width:100% !important; border-radius:16px 16px 0 0 !important; max-height:92vh; overflow-y:auto !important; padding-bottom:calc(24px + env(safe-area-inset-bottom)) !important; animation:srSheetUp 420ms cubic-bezier(0.32,0.72,0,1) both !important; }
 .sr-sheet::before { content:""; display:block; width:36px; height:5px; border-radius:3px; background:rgba(128,128,128,0.35); margin:-8px auto 14px; }
 /* Chat on phones: full-width conversation, people as a row of chips, bigger bubbles */
 .chat-wrap { flex-direction:column !important; height:calc(100vh - 150px) !important; height:calc(100dvh - 150px - env(safe-area-inset-bottom)) !important; min-height:320px !important; background:transparent !important; border:none !important; border-radius:0 !important; box-shadow:none !important; }
 .chat-side { width:100% !important; flex-direction:row !important; align-items:center; gap:6px; overflow-x:auto; background:transparent !important; border-right:none !important; padding:0 0 10px; scrollbar-width:none; }
 .chat-side::-webkit-scrollbar { display:none; }
 .chat-side-h { display:none !important; }
 .chat-people { display:flex !important; flex:none !important; gap:6px; overflow:visible !important; }
 .chat-ch { width:auto !important; flex-shrink:0; min-height:44px; padding:0 12px !important; border:1px solid var(--border) !important; border-radius:12px !important; background:var(--surface) !important; white-space:nowrap; }
 .chat-ch span { font-size:13px !important; }
 .chat-ch.on { border-color:var(--accent) !important; background:var(--accentL) !important; }
 .chat-head { padding:0 2px 8px !important; border-bottom:none !important; }
 .chat-head-ico { display:none !important; }
 .chat-list { background:transparent !important; padding:6px 2px 10px !important; }
 .chat-col { max-width:80% !important; }
 .chat-meta { font-size:11px !important; }
 .chat-bub { font-size:15px !important; line-height:1.4 !important; padding:10px 13px !important; }
 .chat-bub.me { background:var(--text) !important; color:var(--bg) !important; border-radius:16px 16px 4px 16px !important; }
 .chat-bub.them { border-radius:16px 16px 16px 4px !important; }
 .chat-inrow { background:transparent !important; border-top:none !important; padding:8px 0 0 !important; gap:8px !important; }
 .chat-input { height:48px; border-radius:14px !important; padding:0 14px !important; }
 .chat-send { width:48px !important; height:48px !important; border-radius:14px !important; background:var(--text) !important; color:var(--bg) !important; font-size:20px !important; }
 }
 `}</style>

 <Toast toast={toast} />
 {changePwOpen && <ChangePasswordModal email={user.email} onClose={function(){ setChangePwOpen(false); }}
   onChanged={function(){ setChangePwOpen(false); showT("Password updated"); writeAudit("PASSWORD_CHANGED", "self", user.id); }} />}
 {cellDrag && (
   <div aria-hidden="true" className="mono" style={{ position:"fixed", left:cellDrag.x + 12, top:cellDrag.y - 18, zIndex:400, pointerEvents:"none", display:"inline-flex", alignItems:"center", gap:6, padding:"7px 11px", borderRadius:10, fontSize:12, fontWeight:600, background:T.surface, color:T.text, border:"1px solid "+shiftColor(cellDrag.from.shift).border, boxShadow:"0 18px 36px -12px rgba(0,0,0,.55)", transform:"rotate(-2deg)" }}>
     <span style={{ width:8, height:8, borderRadius:2, background:shiftColor(cellDrag.from.shift).dot }} />
     {cellDrag.from.label} · {(shiftDefs.find(function(s){ return s.id === cellDrag.from.shift; }) || {}).label || cellDrag.from.shift}
     <span style={{ color:T.muted, fontWeight:500 }}>{cellDrag.over ? "→ " + cellDrag.over.day : ""}</span>
   </div>
 )}
 <Confirm show={!!confirmRm} title={"Remove "+((confirmRm&&confirmRm.name)||"")} body="This deletes their profile, login, and all assigned shifts." onOk={function(){doRemove(confirmRm);}} onCancel={function(){setConfirmRm(null);}} />

 {/* Mobile nav - fixed structure, no height shifts */}
 <div className="mobile-nav" style={{ flexDirection:"column", background:T.surface, borderBottom:"1px solid "+T.border, position:"sticky", top:0, zIndex:50 }}>

 {/* Row 1: Logo + user - always same height */}
 <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", padding:"9px 16px", height:48, flexShrink:0 }}>
 <div style={{ display:"flex", alignItems:"center", gap:8 }}>
            <LogoMark size={28} />
 <span style={{ fontFamily:"var(--font-ui)", fontWeight:800, fontSize:14, color:T.text }}>ShyftRota</span>
 </div>
 <div style={{ display:"flex", gap:7, alignItems:"center" }}>
 {conflicts.length > 0 && <div style={{ background:T.warningL, border:"1px solid var(--xFDE68A)", borderRadius:6, padding:"3px 8px", color:"var(--x92400E)", fontSize:11 }}>&#9888; {conflicts.length}</div>}
 <div style={{ width:26, height:26, borderRadius:"50%", background:colorFor(user.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:10, fontWeight:700, color:"white" }}>{user.name[0]}</div>
 <button onClick={logout} style={{ ...GBTN, fontSize:13, minHeight:36, padding:"0 12px", whiteSpace:"nowrap" }}>Sign out</button>
 </div>
 </div>

 {/* Row 2: Week nav - ALWAYS rendered, fixed height 36px, fades when not on schedule */}
 {(tab==="schedule"||tab==="myschedule") && <div style={{ display:"flex", alignItems:"center", justifyContent:"center", gap:10, height:44, borderTop:"1px solid "+T.border, background:T.bg, flexShrink:0 }}>
 <button className="tab-btn" onClick={function(){setWeekOff(function(p){return p-1;});}} style={{ background:"none", border:"1px solid "+T.border, borderRadius:6, minWidth:44, minHeight:36, padding:"0 10px", cursor:"pointer", fontSize:18, color:T.muted, lineHeight:1 }} aria-label="Previous week">&#8249;</button>
 <span className="mono" style={{ fontWeight:500, fontSize:12, color:T.text }}>{weekLabel}</span>
 <button className="tab-btn" onClick={function(){setWeekOff(function(p){return p+1;});}} style={{ background:"none", border:"1px solid "+T.border, borderRadius:6, minWidth:44, minHeight:36, padding:"0 10px", cursor:"pointer", fontSize:18, color:T.muted, lineHeight:1 }} aria-label="Next week">&#8250;</button>
 {weekOff !== 0 && <button className="tab-btn" onClick={function(){setWeekOff(0);}} style={{ fontSize:12, minHeight:32, color:T.accent, background:T.accentL, border:"none", borderRadius:20, padding:"0 12px", cursor:"pointer", fontWeight:600 }}>Today</button>}
 </div>}

 </div>

 {/* Mobile bottom nav: 4 main tabs + More */}
{(function(){
  var MAIN = TABS.slice(0, 4);
  var REST = TABS.slice(4);
  var restActive = REST.some(function(t){ return t.id === tab; });
  function NavBtn(props) {
    return (
      <button className="tab-btn" onClick={props.onClick} style={{ flex:1, minWidth:0, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:3, padding:"6px 2px", minHeight:54, border:"none", borderRadius:16, background:props.active?T.text:"transparent", cursor:"pointer", fontFamily:"inherit", color:props.active?T.bg:T.muted, position:"relative" }}>
        <Icon name={props.icon} size={20} />
        <span style={{ fontSize:11, fontWeight:props.active?700:500, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", maxWidth:"100%" }}>{props.label}</span>
        {props.badge > 0 && <span className="mono" style={{ position:"absolute", top:5, left:"calc(50% + 6px)", background:T.accent, color:"white", fontSize:10, fontWeight:600, borderRadius:4, padding:"0 4px", lineHeight:"15px" }}>{props.badge}</span>}
      </button>
    );
  }
  return (
   <>
    {moreOpen && (
     <div className="mobile-bottom sr-backdrop" onClick={function(){ setMoreOpen(false); }} style={{ position:"fixed", inset:0, zIndex:60, background:"rgba(26,23,20,0.35)", alignItems:"flex-end" }}>
      <div className="sr-up" onClick={function(e){ e.stopPropagation(); }} style={{ width:"100%", background:T.surface, borderTop:"1px solid "+T.border, padding:"8px 8px calc(96px + env(safe-area-inset-bottom))" }}>
       {REST.map(function(t){
        var active = tab === t.id;
        return (
         <button key={t.id} onClick={function(){ goTab(t.id, function(){ setMoreOpen(false); }); }} style={{ width:"100%", display:"flex", alignItems:"center", gap:12, padding:"12px 10px", minHeight:48, border:"none", borderBottom:"1px solid "+T.border, background:"transparent", cursor:"pointer", fontFamily:"inherit", fontSize:15, fontWeight:active?700:500, color:active?T.accent:T.text, textAlign:"left" }}>
          <Icon name={TAB_ICONS[t.id]} size={18} />
          <span style={{ flex:1 }}>{t.label.replace(/ \(\d+\)/,"")}</span>
          {t.id==="requests" && pendingAll > 0 && <span className="mono" style={{ background:T.accent, color:"white", fontSize:11, fontWeight:600, borderRadius:4, padding:"1px 6px" }}>{pendingAll}</span>}
         </button>
        );
       })}
      </div>
     </div>
    )}
    <div className="mobile-bottom" style={{ position:"fixed", left:12, right:12, bottom:"calc(10px + env(safe-area-inset-bottom))", zIndex:70, background:T.surface, border:"1px solid "+T.border, borderRadius:22, padding:5, gap:4, boxShadow:"0 12px 30px -14px rgba(0,0,0,0.45)" }}>
     {MAIN.map(function(t){
      return <NavBtn key={t.id} icon={TAB_ICONS[t.id]} label={t.id === "today" ? tr("Who's on") : t.label.replace(/ \(\d+\)/,"").replace("My Schedule","Mine")} active={tab===t.id && !moreOpen} badge={t.id==="requests"?pendingAll:0} onClick={function(){ goTab(t.id, function(){ setMoreOpen(false); }); }} />;
     })}
     <NavBtn icon="menu" label="More" active={restActive || moreOpen} badge={REST.some(function(t){return t.id==="requests";})?pendingAll:0} onClick={function(){ setMoreOpen(!moreOpen); }} />
    </div>
   </>
  );
 })()}

 {/* Desktop layout */}
 <div style={{ display:"flex", minHeight:"100vh" }}>

 {/* Sidebar */}
 <div className="sidebar" style={{ width:220, background:T.surface, borderRight:"1px solid "+T.border, flexDirection:"column", flexShrink:0 }}>
 <div style={{ padding:"18px 16px 14px", borderBottom:"1px solid "+T.border }}>
 <div style={{ display:"flex", alignItems:"center", gap:9 }}>
          <LogoMark size={32} />
 <div>
 <div style={{ fontFamily:"var(--font-ui)", fontWeight:800, fontSize:14, color:T.text }}>ShyftRota</div>
 <div style={{ fontSize:10, color:T.faint }}>{(INDUSTRIES[industry]&&INDUSTRIES[industry].label)||"General"}</div>
 </div>
 </div>
 </div>
 <nav style={{ flex:1, padding:"10px 8px", overflowY:"auto" }}>
 <div style={{ fontSize:10, color:T.faint, fontWeight:600, letterSpacing:"0.06em", textTransform:"uppercase", padding:"0 8px", marginBottom:6 }}>{isAdmin?"Management":"My Workspace"}</div>
 {TABS.map(function(t) {
 var active = tab === t.id;
 return (
 <button key={t.id} onClick={function(){goTab(t.id);}} style={{ width:"100%", display:"flex", alignItems:"center", gap:8, padding:"7px 9px", borderRadius:8, border:"none", cursor:"pointer", fontFamily:"inherit", fontSize:13, fontWeight:active?600:400, color:active?T.accent:T.muted, background:active?T.accentL:"transparent", marginBottom:2, textAlign:"left" }}>
 <Icon name={TAB_ICONS[t.id]} size={15} />
 <span style={{ flex:1 }}>{t.label.replace(/ \(\d+\)/,"")}</span>
 {t.id==="requests" && pendingAll > 0 && <span style={{ background:T.accent, color:"white", fontSize:10, fontWeight:700, borderRadius:20, padding:"1px 6px" }}>{pendingAll}</span>}
 {t.beta && <span className="mono" style={{ fontSize:9, fontWeight:600, letterSpacing:"0.06em", color:T.warning, border:"1px solid "+T.warning, borderRadius:4, padding:"1px 5px" }}>BETA</span>}
 </button>
 );
 })}
 </nav>
 <div style={{ padding:"12px", borderTop:"1px solid "+T.border }}>
 <div style={{ display:"flex", alignItems:"center", gap:8 }}>
 <div style={{ width:30, height:30, borderRadius:"50%", background:colorFor(user.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:700, color:"white", flexShrink:0 }}>{user.name[0]}</div>
 <div style={{ flex:1, minWidth:0 }}>
 <div style={{ fontSize:12, fontWeight:600, color:T.text, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{user.name.split(" ")[0]}</div>
 <div style={{ fontSize:10, color:T.faint, textTransform:"capitalize" }}>{user.role}</div>
 </div>
 <button onClick={logout} style={{ background:"none", border:"1px solid "+T.border, borderRadius:6, color:T.faint, cursor:"pointer", fontSize:11, width:24, height:24, display:"flex", alignItems:"center", justifyContent:"center" }}>&#8617;</button>
 </div>
 </div>
 </div>

 {/* Content */}
 <div style={{ flex:1, display:"flex", flexDirection:"column", minWidth:0 }}>

 {/* Desktop top bar */}
 <div className="dtop-bar" style={{ background:T.surface, borderBottom:"1px solid "+T.border, padding:"13px 24px", alignItems:"center", justifyContent:"space-between", gap:12, flexWrap:"wrap" }}>
 <div>
 <h1 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:17, color:T.text }}>
 {(TABS.find(function(t){return t.id===tab;})&&TABS.find(function(t){return t.id===tab;}).label.replace(/ \(\d+\)/,""))||""}
 </h1>
 <div style={{ fontSize:11, color:T.faint, marginTop:2, display:"flex", alignItems:"center", gap:8 }}>
 <button onClick={function(){setWeekOff(function(p){return p-1;});}} style={{ background:"none", border:"1px solid "+T.border, borderRadius:5, padding:"1px 7px", cursor:"pointer", fontSize:13, color:T.muted }}>&#8249;</button>
 <span className="mono">{weekLabel}</span>
 <button onClick={function(){setWeekOff(function(p){return p+1;});}} style={{ background:"none", border:"1px solid "+T.border, borderRadius:5, padding:"1px 7px", cursor:"pointer", fontSize:13, color:T.muted }}>&#8250;</button>
 {weekOff !== 0 && <button onClick={function(){setWeekOff(0);}} style={{ fontSize:10, color:T.accent, background:T.accentL, border:"none", borderRadius:20, padding:"1px 7px", cursor:"pointer" }}>Today</button>}
 {tz && <span style={{ color:T.faint }}>- {tz}</span>}
 </div>
 </div>
 {isAdmin && (
 <div style={{ display:"flex", gap:8, alignItems:"center", flexWrap:"wrap" }}>
 {conflicts.length > 0 && <div style={{ background:T.warningL, border:"1px solid var(--xFDE68A)", borderRadius:8, padding:"5px 11px", color:"var(--x92400E)", fontSize:12 }}>&#9888; {conflicts.length} conflict{conflicts.length>1?"s":""}</div>}
 <button onClick={function(){exportCSV(emps,weekSched);}} style={{ ...GBTN, fontSize:12 }}>Export CSV</button>
 </div>
 )}
 </div>

 {/* Page content */}
 <div className="main-pad" style={{ flex:1, padding:24, overflowY:"auto", overflowX:"hidden", animation:"fadeIn .2s ease" }}>

 {/* SCHEDULE */}
 {tab==="schedule" && isAdmin && (
 <div>
 {weekOff === 0 && !setupGet(user.property_id, "hidden") && (function(){
   var pid = user.property_id; void setupTick;
   var posted = hasPosted || Object.keys(publishMap).some(function(k){ return publishMap[k] && publishMap[k].publishedAt; });
   var steps = [
     { id:"shifts", done:shiftDefs.length > 0, title:"Add your shift types", sub:"AM, PM, Night Audit… with their times and whether lunch is paid.", action:function(){ goTab("shifts"); }, actionLabel:"Shift types" },
     { id:"team", done:emps.length >= 2, title:"Add your team", sub:"Paste names and emails below. Everyone gets a login with a temporary password.", action:function(){ goTab("employees"); }, actionLabel:"One at a time",
       extra:<BulkAddTeam T={T} BTN={BTN} GBTN={GBTN} INP={INP} supabase={supabase} user={user} defaultRole={indRoles[0]} allDays={DAYS.slice()} existingEmails={accounts.map(function(x){ return String(x.email || "").toLowerCase(); })} showT={showT}
         onAdded={function(list){ setEmps(function(p){ return p.concat(list.map(function(o){ return o.emp; })); }); setAccounts(function(p){ return p.concat(list.filter(function(o){ return o.ok; }).map(function(o){ return { id:"acc"+o.emp.id, name:o.name, email:o.email, role:"employee", eid:o.emp.id }; })); }); if (list.some(function(o){ return o.ok; })) { setupSet(pid, "invite"); setSetupTick(function(x){ return x + 1; }); } }} /> },
     { id:"prefs", done:setupGet(pid, "prefs"), title:"Choose time clock and layout", sub:"Turn the time clock off if your team clocks in with payroll. Pick how the schedule looks.", action:function(){ setSettingsSub("general"); goTab("settings"); }, actionLabel:"Settings" },
     { id:"post", done:posted, title:"Build and post your first week", sub:"Tap Auto-Generate, fix anything that looks off, then Post. Your team gets it by email and on their phones.", action:function(){ var el = document.getElementById("build-card"); if (el) el.scrollIntoView({ behavior:"smooth", block:"center" }); }, actionLabel:"Show me" },
     { id:"invite", done:setupGet(pid, "invite"), title:"Get everyone on their phones", sub:"Send this to the team chat or by text. Adding it to the home screen makes it feel like an app.", action:function(){ try { navigator.clipboard.writeText("Our schedule is on ShyftRota now. Log in at app.shyftrota.com with the email and password I sent you, then tap Share → Add to Home Screen so it's one tap away."); showT("Invite copied. Paste it in your group text."); } catch(e) { showT("Couldn't copy", "error"); } setupSet(pid, "invite"); setSetupTick(function(x){ return x + 1; }); }, actionLabel:"Copy invite" }
   ];
   if (steps.every(function(s){ return s.done; })) return null;
   return <SetupChecklist T={T} CARD={CARD} BTN={BTN} GBTN={GBTN} steps={steps} onHide={function(){ setupSet(pid, "hidden"); setSetupTick(function(x){ return x + 1; }); }} />;
 })()}

 {/* RIGHT NOW */}
 {weekOff === 0 && (function(){
   var todayShifts = weekSched[todayName] || {};
   var onToday = emps.filter(function(e){ return todayShifts[e.id]; });
   var now = new Date(); var nowH = now.getHours() + now.getMinutes()/60;
   var hr = now.getHours(); var mn = String(now.getMinutes()).padStart(2,"0"); var ap = hr>=12?"PM":"AM"; hr = hr%12||12;
   var rows = onToday.map(function(e){
     var t = shiftTimesFor(todayName, e.id, todayShifts[e.id]);
     var a = hrsOf(t.start), b = hrsOf(t.end); if (a !== null && b !== null && b <= a) b += 24;
     var lp = timeclock.slice().reverse().find(function(x){ return x.eid===e.id && new Date(x.ts).toDateString()===now.toDateString(); });
     return { emp:e, t:t, s:a, en:b, isIn: !!lp && (lp.type==="in" || lp.type==="lunch_in"), onBreak: !!lp && lp.type==="lunch_out", onNow: a !== null && nowH >= a && nowH < b };
   });
   var onNow = rows.filter(function(r){ return r.onNow || r.isIn || r.onBreak; });
   var upcoming = rows.filter(function(r){ return r.s !== null && r.s > nowH; }).sort(function(x,y){ return x.s-y.s; });
   var nextGroup = upcoming.filter(function(r){ return upcoming.length && r.s === upcoming[0].s; });
   return (
     <section aria-label="Right now" style={{ display:"flex", flexWrap:"wrap", alignItems:"center", gap:"14px 24px", padding:"14px 18px", marginBottom:16, background:T.surface, border:"1px solid "+T.border, borderRadius:8 }}>
       <div style={{ display:"flex", alignItems:"baseline", gap:10 }}>
         <span style={{ fontFamily:MONO, fontSize:28, fontWeight:500, letterSpacing:"-0.05em", lineHeight:1, color:T.text }}>{hr}:{mn}<span style={{ fontSize:12, letterSpacing:0, color:T.faint, marginLeft:4 }}>{ap}</span></span>
         <span style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>{now.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"}).toUpperCase()}</span>
       </div>
       <div style={{ display:"flex", alignItems:"center", gap:8, flex:"1 1 320px", minWidth:0, flexWrap:"wrap" }}>
         <span style={{ display:"flex", alignItems:"center", gap:6, fontFamily:MONO, fontSize:11, color:T.muted, whiteSpace:"nowrap", marginRight:4 }}><span style={{ width:6, height:6, borderRadius:"50%", background:T.success }} />ON NOW · {onNow.length}</span>
         {onNow.map(function(r){ return (
           <span key={r.emp.id} style={{ display:"inline-flex", alignItems:"center", gap:6, height:28, padding:"0 10px 0 3px", border:"1px solid "+T.border, borderRadius:14, fontSize:12, color:r.onBreak?T.muted:T.text }}>
             <Avatar emp={r.emp} size={22} />{r.emp.name.split(" ")[0]}
             {r.onBreak ? <span style={{ fontFamily:MONO, fontSize:10, color:T.warning }}>BREAK</span> : !r.isIn ? <span style={{ fontFamily:MONO, fontSize:10, color:T.accent }}>NOT IN</span> : null}
           </span>
         ); })}
         {onNow.length === 0 && <span style={{ fontSize:12, color:T.faint }}>{onToday.length ? "Nobody on yet" : "Nobody scheduled today"}</span>}
       </div>
       {nextGroup.length > 0 && <div style={{ fontFamily:MONO, fontSize:11, color:T.faint, whiteSpace:"nowrap" }}>NEXT {shortT(nextGroup[0].t.start).toUpperCase()} · <span style={{ color:T.text }}>{nextGroup.map(function(r){ return r.emp.name.split(" ")[0]; }).join(", ").toUpperCase()}</span></div>}
     </section>
   );
 })()}

 <PublishBar
   publishedAt={weekPub && weekPub.publishedAt}
   editedSince={editedSince}
   onPublish={publishWeek}
   onUnpublish={unpublishWeek}
   onEmail={emailWeek}
   emailBusy={emailBusy}
   isPastWeek={isPastWeek}
   busy={publishBusy}
 />

 {/* Past week banner */}
 {isPastWeek && (
 <div style={{ background:"var(--xFFF7ED)", border:"1px solid var(--xFED7AA)", borderRadius:10, padding:"10px 16px", marginBottom:14, display:"flex", alignItems:"center", gap:10 }}>
 <Icon name="lock" size={18} color="var(--x9A3412)" />
 <div>
 <div style={{ fontWeight:600, fontSize:13, color:"var(--x9A3412)" }}>Past week - read only</div>
 <div style={{ fontSize:12, color:"var(--xC2410C)", marginTop:1 }}>This schedule is locked as a historical record. Navigate to the current or future week to make changes.</div>
 </div>
 </div>
 )}

 {/* Schedule toolbar */}
 <div id="build-card" style={{ ...CARD, padding:"12px 16px", marginBottom:16, display:"flex", alignItems:"center", justifyContent:"space-between", flexWrap:"wrap", gap:12 }}>
 <div>
 <div style={{ fontWeight:700, fontSize:14, color:T.text }}>
 {isPastWeek ? "Schedule History" : isFutureWeek ? "Plan Ahead" : "Build Your Schedule"}
 </div>
 <div style={{ fontSize:12, color:T.muted, marginTop:2 }}>
 {isPastWeek ? "Archived schedule - view only." : "Click any cell to assign a shift. Use auto-generate as a starting point, then adjust."}
 </div>
 </div>
 <div style={{ display:"flex", gap:8, flexWrap:"wrap", alignItems:"center" }}>
  <div style={{ display:"flex", background:T.bg, border:"1px solid "+T.border, borderRadius:8, padding:2 }}>
   <button onClick={function(){setSchedView("week");}} style={{ padding:"5px 12px", borderRadius:6, border:"none", background:schedView==="week"?T.surface:"transparent", color:schedView==="week"?T.text:T.faint, fontSize:11, fontWeight:schedView==="week"?700:400, cursor:"pointer", fontFamily:"inherit" }}>Week</button>
   <button onClick={function(){setSchedView("day");}} style={{ padding:"5px 12px", borderRadius:6, border:"none", background:schedView==="day"?T.surface:"transparent", color:schedView==="day"?T.text:T.faint, fontSize:11, fontWeight:schedView==="day"?700:400, cursor:"pointer", fontFamily:"inherit" }}>Day</button>
  </div>
  <button onClick={function(){setVolOpen(!volOpen);}} style={{ ...GBTN, fontSize:12, color:volOpen?T.accent:T.muted, borderColor:volOpen?T.accent:T.border }}>{volOpen?"Hide volume":"Volume"}</button>
 {!isPastWeek && <button onClick={clearWeek} style={{ ...GBTN, fontSize:12, display:"flex", alignItems:"center", gap:6, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Clear</button>}
  {!isPastWeek && <button onClick={function(){ var o=!tplOpen; setTplOpen(o); setTplConfirm(null); if (o && templates===null) loadTemplates(); }} style={{ ...GBTN, fontSize:12, color:tplOpen?T.accent:T.muted, borderColor:tplOpen?T.accent:T.border }}>Templates</button>}
  {!isPastWeek && <button onClick={autoGenerate} style={{ ...BTN, fontSize:12, display:"flex", alignItems:"center", gap:6, background:"linear-gradient(135deg,var(--xC84B31),var(--xE05C40))" }}>Auto-Generate</button>}
 </div>
 </div>


 {/* Shift legend */}
                <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:10, alignItems:"center" }}>
                  <span style={{ fontSize:11, color:T.faint, fontWeight:600, textTransform:"uppercase", letterSpacing:"0.05em" }}>Dept:</span>
                  <button onClick={function(){setDeptFilter("all");}} style={{ padding:"4px 12px", borderRadius:20, border:"1px solid "+(deptFilter==="all"?T.accent:T.border), background:deptFilter==="all"?T.accentL:"transparent", color:deptFilter==="all"?T.accent:T.muted, fontSize:12, cursor:"pointer", fontWeight:deptFilter==="all"?600:400 }}>All</button>
                  {depts.map(function(d){ return <button key={d.id} onClick={function(){setDeptFilter(deptFilter===d.id?"all":d.id);}} style={{ padding:"4px 12px", borderRadius:20, border:"1px solid "+(deptFilter===d.id?d.color:T.border), background:deptFilter===d.id?(d.color+"22"):"transparent", color:deptFilter===d.id?d.color:T.muted, fontSize:12, cursor:"pointer", fontWeight:deptFilter===d.id?600:400 }}>{d.name}</button>; })}
                </div>
 <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:16 }}>
 {shiftDefs.map(function(s) {
 var c = shiftColor(s.id);
 return (
 <div key={s.id} style={{ display:"flex", alignItems:"center", gap:5, padding:"4px 9px", borderRadius:20, background:c.bg, border:"1px solid "+c.border }}>
 <div style={{ width:6, height:6, borderRadius:"50%", background:c.dot }} />
 <span style={{ fontSize:10, color:c.text, fontWeight:500 }}>{s.label} {to12(s.start)}</span>
 </div>
 );
 })}
 </div>

 <div style={{ display:"flex", flexWrap:"wrap", gap:20, alignItems:"flex-start" }}>
 <div style={{ flex:"999 1 620px", minWidth:0 }}>
 {schedView==="day" && (function(){
   var days = orderedDays();
   var sel = tlDay && days.indexOf(tlDay) >= 0 ? tlDay : (weekOff === 0 ? todayName : days[0]);
   var selIdx = days.indexOf(sel);
   var iso = dayToISODate(weekOff, sel);
   var daySched = weekSched[sel] || {};
   var vEmps = scopedEmps();
   var vol = dailyVol[iso] || null;
   function show(v){ return v === null || v === undefined || v === "" ? "—" : v; }
   function pct(h){ var x = h - 6; if (x < 0) x += 24; return Math.max(0, Math.min(100, x / 24 * 100)); }
   var rows = vEmps.map(function(e){
     var sh = daySched[e.id];
     if (!sh) return { emp:e, off:true, pto:onPtoOn(e.id, iso) };
     var t = shiftTimesFor(sel, e.id, sh); var a = hrsOf(t.start), b = hrsOf(t.end);
     if (a === null || b === null) return { emp:e, sh:sh, t:t, s:6, en:6, nobar:true };
     if (b <= a) b += 24;
     return { emp:e, sh:sh, t:t, s:a, en:b };
   });
   var on = rows.filter(function(r){ return !r.off; }).sort(function(x,y){ return (x.s<6?x.s+24:x.s) - (y.s<6?y.s+24:y.s); });
   var pto = rows.filter(function(r){ return r.off && r.pto; });
   var free = rows.filter(function(r){ return r.off && !r.pto; });
   var hrsTotal = on.reduce(function(acc, r){ return acc + (r.nobar ? shiftHours(r.sh, shiftDefs) : paidHours(r.en - r.s, isPaidLunch(r.sh, shiftDefs))); }, 0);
   var LONG = { Sun:"Sunday", Mon:"Monday", Tue:"Tuesday", Wed:"Wednesday", Thu:"Thursday", Fri:"Friday", Sat:"Saturday" };
   var GRID = { display:"grid", gridTemplateColumns:"92px minmax(0, 1fr)", columnGap:8, alignItems:"center" };
   var TRACK = { position:"relative", height:26, backgroundImage:"linear-gradient(to right, var(--border) 1px, transparent 1px)", backgroundSize:"25% 100%" };
   function shortName(n){ var p = n.split(" "); return p[0] + (p.length > 1 ? " " + p[p.length-1].slice(0,1) + "." : ""); }
   return (
     <div style={{ marginBottom:16 }}>
       <div role="tablist" aria-label="Days" style={{ display:"grid", gridTemplateColumns:"repeat(7, minmax(0, 1fr))", gap:4, marginBottom:16 }}>
         {days.map(function(d, di){
           var v = dailyVol[dayToISODate(weekOff, d)];
           var need = suggestCover(v, volThresholds);
           var have = coverageForDay(vEmps, weekSched[d] || {}, shiftDefs);
           var active = d === sel; var isToday = weekOff === 0 && d === todayName;
           function seg(b, tone){ var col = need ? (have[b] < need[b] ? T.accent : tone) : (have[b] ? tone : T.border); return <span key={b} style={{ flex:1, height:3, background:col }} />; }
           return (
             <button key={d} role="tab" aria-selected={active} aria-label={LONG[d] + " " + getDayDate(di, weekOff)} onClick={function(){ setTlDay(d); }} style={{ minHeight:60, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:4, padding:"6px 2px", background:active?T.surface:"transparent", border:"1px solid "+(active?T.border:"transparent"), borderRadius:6, cursor:"pointer", fontFamily:"inherit" }}>
               <span style={{ fontSize:11, fontWeight:700, color:isToday?T.accent:T.faint }}>{d.slice(0,1)}</span>
               <span style={{ fontFamily:MONO, fontSize:13, color:T.text, fontWeight:active?600:400 }}>{String(getDayDate(di, weekOff)).split(" ").pop()}</span>
               <span style={{ display:"flex", gap:2, width:22 }}>{seg("am","var(--sc-am-dot)")}{seg("mid","var(--sc-mid-dot)")}{seg("pm","var(--sc-pm-dot)")}</span>
             </button>
           );
         })}
       </div>
       <div style={{ display:"flex", alignItems:"flex-end", justifyContent:"space-between", gap:12, flexWrap:"wrap", marginBottom:12 }}>
         <div>
           <div style={{ fontSize:22, fontWeight:800, letterSpacing:"-0.02em", color:T.text }}>{LONG[sel]}</div>
           <div style={{ fontFamily:MONO, fontSize:12, color:T.faint, marginTop:2 }}>{String(getDayDate(selIdx, weekOff)).toUpperCase()} · {on.length} ON · {Math.round(hrsTotal*10)/10} HRS</div>
         </div>
         {vol && <div style={{ display:"flex", gap:14, fontFamily:MONO, textAlign:"right" }}>
           {[["OCC", show(vol.occupancy) === "—" ? "—" : vol.occupancy + "%"], ["ARR", show(vol.arrivals)], ["DEP", show(vol.departures)]].map(function(x){ return <div key={x[0]}><div style={{ fontSize:11, color:T.faint }}>{x[0]}</div><div style={{ fontSize:15, fontWeight:600, color:T.text }}>{x[1]}</div></div>; })}
         </div>}
       </div>
       {volOpen && (
   <div style={{ display:"grid", gridTemplateColumns:"repeat(3, minmax(0, 1fr))", gap:8, marginBottom:12 }}>
     {[["arrivals","Arrivals"],["departures","Due outs"],["occupancy","Occ %"]].map(function(x){ return (
       <label key={x[0]} style={{ display:"flex", flexDirection:"column", gap:4, fontSize:10, fontWeight:600, color:T.faint, letterSpacing:"0.04em", textTransform:"uppercase" }}>{x[1]}{volInput(iso, x[0], LONG[sel] + " " + x[1].toLowerCase())}</label>
     ); })}
   </div>
 )}
 <div style={{ border:"1px solid "+T.border, borderRadius:8, background:T.surface, padding:"8px 12px 4px" }}>
         <div style={{ ...GRID, fontFamily:MONO, fontSize:11, color:T.faint, marginBottom:4 }}>
           <span />
           <div style={{ position:"relative", height:14 }}>{[["6a",0],["12p",25],["6p",50],["12a",75]].map(function(x){ return <span key={x[0]} style={{ position:"absolute", left:x[1]+"%" }}>{x[0]}</span>; })}</div>
         </div>
         {on.length === 0 && <div style={{ padding:"18px 0", fontSize:13, color:T.faint, textAlign:"center", borderTop:"1px solid "+T.border }}>Nobody scheduled. Use Auto-Generate or the week view to add shifts.</div>}
         {on.map(function(r){
           var c = shiftColor(r.sh);
           var left = r.nobar ? 0 : pct(r.s); var width = r.nobar ? 100 : Math.max(4, Math.min(100 - left, (r.en - r.s) / 24 * 100));
           return (
             <div key={r.emp.id} style={{ ...GRID, minHeight:42, borderTop:"1px solid "+T.border }}>
               <div style={{ display:"flex", alignItems:"center", gap:7, minWidth:0 }}><Avatar emp={r.emp} size={22} /><span style={{ fontSize:13, fontWeight:600, color:T.text, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{shortName(r.emp.name)}</span></div>
               <div style={TRACK}>
                 <div title={r.t.label} style={{ position:"absolute", left:left+"%", width:width+"%", top:0, bottom:0, boxSizing:"border-box", background:c.bg, border:"1px solid "+c.border, borderRadius:4, display:"flex", alignItems:"center", padding:"0 6px", overflow:"hidden", whiteSpace:"nowrap", fontFamily:MONO, fontSize:11, color:c.text }}>{r.nobar ? r.t.label : shortT(r.t.start) + "–" + shortT(r.t.end)}</div>
               </div>
             </div>
           );
         })}
         {pto.map(function(r){ return (
           <div key={r.emp.id} style={{ ...GRID, minHeight:42, borderTop:"1px solid "+T.border }}>
             <div style={{ display:"flex", alignItems:"center", gap:7, minWidth:0 }}><Avatar emp={r.emp} size={22} /><span style={{ fontSize:13, fontWeight:600, color:T.faint, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{shortName(r.emp.name)}</span></div>
             <div style={{ height:26, border:"1px dashed "+T.border, borderRadius:4, display:"flex", alignItems:"center", padding:"0 8px", fontSize:11, color:T.faint }}>Time off</div>
           </div>
         ); })}
       </div>
             {free.length > 0 && (
         <div style={{ marginTop:14 }}>
           <div style={{ fontFamily:MONO, fontSize:11, color:T.faint, marginBottom:7 }}>NOT SCHEDULED · {free.length}</div>
           <div style={{ display:"flex", flexWrap:"wrap", gap:6 }}>
             {free.map(function(r){ var avail = (r.emp.avail || []).indexOf(sel) >= 0; return (
               <span key={r.emp.id} style={{ display:"inline-flex", alignItems:"center", gap:6, height:28, padding:"0 10px 0 3px", border:"1px solid "+T.border, borderRadius:14, fontSize:12, color:avail?T.text:T.faint }}>
                 <Avatar emp={r.emp} size={22} />{r.emp.name.split(" ")[0]}{cellNotes[iso+"_"+r.emp.id] ? <span style={{ fontSize:11, fontWeight:600, color:T.text }}>· {cellNotes[iso+"_"+r.emp.id]}</span> : (!avail && <span style={{ fontFamily:MONO, fontSize:10 }}>OFF</span>)}
               </span>
             ); })}
           </div>
         </div>
       )}
     </div>
   );
 })()}

 {tplOpen && !isPastWeek && (function(){
  var weekHasShifts = DAYS.some(function(d){ return weekSched[d] && Object.keys(weekSched[d]).some(function(k){ return weekSched[d][k]; }); });
  function replaceBtn(key, onGo, text) {
   var armed = tplConfirm === key;
   return <button onClick={function(){ if (weekHasShifts && !armed) { setTplConfirm(key); return; } onGo(); }} style={armed ? { ...BTN, fontSize:12, padding:"5px 12px", minHeight:0, background:T.danger } : { ...BTN, fontSize:12, padding:"5px 12px", minHeight:0 }}>{armed ? "Tap again to replace this week" : text}</button>;
  }
  var ROW = { display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, flexWrap:"wrap", padding:"10px 0", borderTop:"1px solid "+T.border };
  return (
   <div style={{ ...CARD, marginBottom:16 }}>
    <div style={{ fontSize:14, fontWeight:700, color:T.text }}>Templates</div>
    <div style={{ fontSize:12, color:T.muted, marginTop:2, marginBottom:10 }}>Reuse a week you've already built. Applies to {weekLabel} only; anyone on time off is skipped.</div>
    <div style={ROW}>
     <div><div style={{ fontSize:13, fontWeight:600, color:T.text }}>Last week</div><div style={{ fontSize:11, color:T.faint }}>Copy the week before this one</div></div>
     <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
      {replaceBtn("last", function(){ copyLastWeek("replace"); }, "Copy")}
      {weekHasShifts && <button onClick={function(){ copyLastWeek("fill"); }} style={{ ...GBTN, fontSize:12, padding:"5px 12px" }}>Fill gaps only</button>}
     </div>
    </div>
    {templates===null && <div style={{ ...ROW, fontSize:13, color:T.faint }}>Loading…</div>}
    {(templates||[]).map(function(t){
     var n = 0; Object.keys(t.pattern||{}).forEach(function(d){ n += Object.keys(t.pattern[d]||{}).length; });
     var delArmed = tplConfirm === "del-"+t.id;
     return (
      <div key={t.id} style={ROW}>
       <div style={{ minWidth:0 }}><div style={{ fontSize:13, fontWeight:600, color:T.text }}>{t.name}</div><div style={{ fontSize:11, color:T.faint }}>{n} shifts</div></div>
       <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
        {replaceBtn("tpl-"+t.id, function(){ applyPattern(t.pattern, "replace", t.name); }, "Apply")}
        {weekHasShifts && <button onClick={function(){ applyPattern(t.pattern, "fill", t.name); }} style={{ ...GBTN, fontSize:12, padding:"5px 12px" }}>Fill gaps only</button>}
        <button onClick={function(){ if (!delArmed) { setTplConfirm("del-"+t.id); return; } deleteTemplate(t); }} style={{ ...GBTN, fontSize:12, padding:"5px 10px", color:T.danger, borderColor:"var(--xFCA5A5)" }}>{delArmed ? "Tap to delete" : "Delete"}</button>
       </div>
      </div>
     );
    })}
    <div style={{ ...ROW, flexWrap:"nowrap" }}>
     <input value={tplName} onChange={function(e){ setTplName(e.target.value); }} placeholder="Name this week, e.g. Standard week" maxLength={60} style={{ ...INP, flex:1, minWidth:0 }} />
     <button onClick={saveTemplate} disabled={!weekHasShifts} style={{ ...GBTN, fontSize:12, flexShrink:0, opacity:weekHasShifts?1:0.5 }}>Save this week</button>
    </div>
   </div>
  );
 })()}
 {schedView==="week" && schedLayout !== "grid" && schedLayout !== "timeline" && (
   <AltSchedule layout={schedLayout} T={T} days={orderedDays()} weekSched={weekSched} emps={scopedEmps()} shiftDefs={shiftDefs}
     timesFor={shiftTimesFor} color={shiftColor} hrsOf={hrsOf} shortT={shortT}
     todayName={weekOff === 0 ? todayName : null} todayIso={isoDate(new Date())} locked={isPastWeek}
     iso={function(d){ return dayToISODate(weekOff, d); }} dayIso={dayToISODate} dayDate={function(i){ return getDayDate(i, weekOff); }}
     onPto={onPtoOn} assign={assignShift} remove={removeShift} onDragStart={beginCellDrag} cellDrag={cellDrag} isDropOver={isDropOver}
     sched={Object.assign({}, monthSched, sched)} weekOff={weekOff} weekStartDate={getWeekStart(weekOff)}
     openDay={function(off, d){ setWeekOff(off); setTlDay(d); setSchedView("day"); }} />
 )}
 {schedView==="week" && (schedLayout === "grid" || schedLayout === "timeline") && (
 <div style={{ ...CARD, padding:0, overflow:"hidden", marginBottom:16 }}>
 <div style={{ overflowX:"auto" }}>
 <table style={{ width:"100%", borderCollapse:"collapse", minWidth:620 }}>
 <thead>
 {volOpen && (function(){
   var vDays = orderedDays(); var vEmps = scopedEmps();
   var LBLC = { padding:"4px 14px", textAlign:"left", color:T.faint, fontSize:10, fontWeight:600, letterSpacing:"0.04em", textTransform:"uppercase", whiteSpace:"nowrap", position:"sticky", left:0, zIndex:2, background:T.surface };
   function total(field){ var t = 0, n = 0; vDays.forEach(function(d){ var v = (dailyVol[dayToISODate(weekOff, d)] || {})[field]; if (v !== null && v !== undefined && v !== "") { t += Number(v); n++; } }); return n ? (field === "occupancy" ? Math.round(t / n) + "%" : t) : ""; }
   var rowsDef = [["arrivals","Arrivals"],["departures","Due outs"],["occupancy","Occ %"]];
   return (
     <>
       {rowsDef.map(function(rd, ri){ return (
         <tr key={rd[0]} style={{ background:T.surface }}>
           <th scope="row" className="emp-th" style={{ ...LBLC, paddingTop:ri === 0 ? 10 : 4 }}>{rd[1]}</th>
           {vDays.map(function(d){ var iso = dayToISODate(weekOff, d); return <td key={d} style={{ padding:(ri === 0 ? "10px" : "4px") + " 4px 4px" }}>{volInput(iso, rd[0], d + " " + rd[1].toLowerCase())}</td>; })}
           <td className="mono" style={{ padding:"4px 6px", textAlign:"center", fontSize:11, color:T.faint }}>{total(rd[0])}</td>
         </tr>
       ); })}
       <tr style={{ background:T.surface }}>
         <th scope="row" className="emp-th" style={{ ...LBLC, padding:"6px 14px 10px", borderBottom:"1px solid "+T.border }}>Need <span style={{ textTransform:"none", letterSpacing:0, fontWeight:500 }}>AM·Mid·PM</span></th>
         {vDays.map(function(d){
           var need = suggestCover(dailyVol[dayToISODate(weekOff, d)], volThresholds);
           var have = coverageForDay(vEmps, weekSched[d] || {}, shiftDefs);
           return (
             <td key={d} className="mono" style={{ padding:"6px 4px 10px", textAlign:"center", fontSize:11, color:T.muted, borderBottom:"1px solid "+T.border, whiteSpace:"nowrap" }}>
               {need ? ["am","mid","pm"].map(function(b, bi){ var short = have[b] < need[b]; return <span key={b}>{bi ? "·" : ""}<span style={{ color:short ? T.accent : T.muted, fontWeight:short ? 700 : 400 }}>{need[b]}</span></span>; }) : "—"}
             </td>
           );
         })}
         <td style={{ borderBottom:"1px solid "+T.border }} />
       </tr>
     </>
   );
 })()}
 <tr style={{ background:T.bg }}>
 <th className="emp-th" style={{ padding:"10px 14px", textAlign:"left", color:T.faint, fontSize:10, fontWeight:600, borderBottom:"1px solid "+T.border, width:150, letterSpacing:"0.04em", textTransform:"uppercase", position:"sticky", left:0, zIndex:2, background:T.bg }}>Employee</th>
 {orderedDays().map(function(d, di) {
 var dd = getDayDate(di, weekOff);
 return (
 <th key={d} style={{ padding:"8px 4px", textAlign:"center", color:T.faint, fontSize:10, fontWeight:600, borderBottom:"1px solid "+T.border }}>
 <div style={{ fontSize:9, textTransform:"uppercase" }}>{d}</div>
 <div style={{ color:T.text, fontWeight:700, fontSize:11, marginTop:1 }}>{dd}</div>
 <div><CoverBadge vol={dailyVol[dayToISODate(weekOff, d)]} thresholds={volThresholds} actual={coverageForDay(emps.filter(function(e){ return deptFilter==="all" || e.dept===deptFilter; }), weekSched[d]||{}, shiftDefs)} /></div>
 </th>
 );
 })}
 <th style={{ padding:"10px 6px", textAlign:"center", color:T.faint, fontSize:10, fontWeight:600, borderBottom:"1px solid "+T.border, textTransform:"uppercase" }}>Hrs</th>
 </tr>
 </thead>
 <tbody>
 {emps.filter(function(emp){ return deptFilter==="all" || emp.dept===deptFilter; }).map(function(emp, ri) {
 var hrs = weekHours(emp.id, weekSched, shiftDefs);
 var over = hrs > emp.max;
 return (
 <tr key={emp.id} style={{ borderBottom:"1px solid "+T.border, background:ri%2===0?T.surface:T.bg }}>
 <td className="emp-cell" style={{ padding:"9px 14px", position:"sticky", left:0, zIndex:1, background:ri%2===0?T.surface:T.bg }}>
 <div onClick={function(){if(!isPastWeek)fillEmployeeWeek(emp);}} title={isPastWeek?"":"Click to fill "+emp.name.split(" ")[0]+"'s week (availability, PTO respected)"} className={isPastWeek?"":"hv"} style={{ display:"flex", alignItems:"center", gap:9, cursor:isPastWeek?"default":"pointer", borderRadius:8, padding:"2px 4px", margin:"-2px -4px" }}>
 <div style={{ width:26, height:26, borderRadius:"50%", background:colorFor(emp.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:10, fontWeight:700, color:"white", flexShrink:0 }}>{initials(emp.name)}</div>
 <div>
 <div style={{ fontSize:12, fontWeight:600, color:T.text, whiteSpace:"nowrap" }}><span className="nm-full">{emp.name}</span><span className="nm-short">{emp.name.split(" ")[0]}{emp.name.split(" ").length>1 ? " "+emp.name.split(" ").slice(-1)[0][0]+"." : ""}</span></div>
 <div className="emp-sub" style={{ fontSize:10, color:T.faint, display:"flex", alignItems:"center", gap:3 }}>{emp.role}{(function(){ var dd=depts.find(function(x){return x.id===emp.dept;}); return dd?<span style={{ color:deptInk(dd.color), fontWeight:600, marginLeft:2, whiteSpace:"nowrap" }}>· {dd.name}</span>:null; })()}</div>
 </div>
 </div>
 </td>
 {orderedDays().map(function(d) {
 var shift = weekSched[d] && weekSched[d][emp.id];
 var avail = emp.avail.indexOf(d) >= 0;
 var cellDateStr = dayToISODate(weekOff, d);
 var onApprovedPTO = ptos.some(function(p){ return p.eid===emp.id && p.status==="approved" && cellDateStr>=p.startDate && cellDateStr<=(p.endDate||p.startDate); });
 var cKey = onApprovedPTO ? (emp.name+" on "+d+" (approved time off)") : (emp.name+" on "+d+" (unavailable)");
 var conflict = shift && (onApprovedPTO || !avail);
 var isOvr = conflict && overruled.indexOf(cKey) >= 0;
 var isSel = selCell && selCell.day===d && selCell.eid===emp.id;
 var cellBg = isDropOver(d, emp.id) ? T.accentL : isSel?"var(--xFDF0ED)":(conflict&&!isOvr)?"var(--xFEF2F2)":(!avail?"var(--xF8FAFC)":"inherit");
 return (
 <td key={d} className={isPastWeek?"":"hv"} data-cell="1" data-drop-day={d} data-drop-eid={emp.id} onClick={function(ev){ if (isPastWeek) return; var r = ev.currentTarget.getBoundingClientRect(); setSelCell(isSel?null:{day:d,eid:emp.id,rect:{top:r.top,bottom:r.bottom,left:r.left,width:r.width}}); }} style={{ padding:"6px 4px", textAlign:"center", background:cellBg, position:"relative", transition:"background .1s" }}>
 {shift ? (
 <div className="mono" onPointerDown={function(ev){ beginCellDrag(ev, { day:d, eid:emp.id, shift:shift, label:emp.name.split(" ")[0] }); }} title="Drag to move" style={{ cursor:isPastWeek?"default":"grab", opacity:cellDrag && cellDrag.from.day===d && String(cellDrag.from.eid)===String(emp.id) ? 0.35 : 1, display:"inline-flex", alignItems:"center", gap:3, padding:"3px 7px", borderRadius:4, fontSize:10, fontWeight:500, background:shiftColor(shift).bg, color:shiftColor(shift).text, border:"1px solid "+shiftColor(shift).border, whiteSpace:"nowrap" }}>
 <span style={{ width:5, height:5, borderRadius:"50%", background:shiftColor(shift).dot, display:"inline-block", flexShrink:0 }} />
 {(function(){
 var ovKey = overrideKey(weekOff,d,emp.id);
 var ov = shiftOverrides[ovKey];
 if (ov) return shortT(ov.start)+"–"+shortT(ov.end);
 var def=shiftDefs.find(function(d2){return d2.id===shift;});
 return def ? shortT(def.start)+"–"+shortT(def.end) : shift.split(" ")[0];
 })()}
 {conflict && !isOvr && <span style={{ color:T.danger, marginLeft:2 }}>!</span>}
 {isOvr && <span style={{ color:T.text, marginLeft:2 }}>&#10003;</span>}
 </div>
 ) : cellNotes[overrideKey(weekOff,d,emp.id)] ? null : avail ? (
 <span style={{ color:T.border, fontSize:16 }}>+</span>
 ) : (
 <span style={{ color:T.border }}>&#8212;</span>
 )}
 {cellNotes[overrideKey(weekOff,d,emp.id)] && (
   <div title={cellNotes[overrideKey(weekOff,d,emp.id)]} style={{ fontSize:10, fontWeight:600, color:T.text, marginTop:shift?3:0, maxWidth:96, marginLeft:"auto", marginRight:"auto", whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", padding:"2px 6px", borderRadius:4, border:"1px dashed "+T.border, background:T.surface }}>{cellNotes[overrideKey(weekOff,d,emp.id)]}</div>
 )}
 {isSel && (
 <div data-shift-pop="1" role="menu" aria-label={"Shift for "+emp.name+" on "+d} onClick={function(e){ e.stopPropagation(); }} style={popPlacement(selCell.rect)}>
 {shiftDefs.map(function(s) {
 var c = shiftColor(s.id);
 return (
 <div key={s.id} className="hv2" onClick={function(e){e.stopPropagation();assignShift(d,emp.id,s.id);}} style={{ display:"flex", alignItems:"center", gap:8, minHeight:40, padding:"0 10px", borderRadius:7, fontSize:13, color:c.text, marginBottom:2, cursor:"pointer", whiteSpace:"nowrap" }}>
 <span style={{ width:7, height:7, borderRadius:"50%", background:c.dot, flexShrink:0 }} /><span style={{ flex:1, fontWeight:600 }}>{s.label}</span><span className="mono" style={{ fontSize:11, color:c.text, opacity:0.8 }}>{shortT(s.start)}–{shortT(s.end)}</span>
 </div>
 );
 })}
 <div onClick={function(e){
   e.stopPropagation();
   setEditNote({ day:d, eid:emp.id, empName:emp.name, text:cellNotes[overrideKey(weekOff,d,emp.id)]||"" });
   setSelCell(null);
 }} style={{ display:"flex", alignItems:"center", padding:"6px 10px", borderRadius:7, fontSize:12, color:T.text, cursor:"pointer", marginTop:4, borderTop:"1px solid "+T.border }} className="hv">
   &#9998; {cellNotes[overrideKey(weekOff,d,emp.id)] ? "Edit note" : "Add a note (e.g. La Jolla)"}
 </div>
 {shift && (
   <div onClick={function(e){
     e.stopPropagation();
     var ovKey = overrideKey(weekOff,d,emp.id);
     var ov = shiftOverrides[ovKey];
     var def = shiftDefs.find(function(sd){return sd.id===shift;});
     setEditOverride({ day:d, eid:emp.id, empName:emp.name, shiftId:shift, start:ov?ov.start:(def?def.start:"09:00"), end:ov?ov.end:(def?def.end:"17:00") });
     setSelCell(null);
   }} style={{ display:"flex", alignItems:"center", padding:"6px 10px", borderRadius:7, fontSize:12, color:T.accent, cursor:"pointer", marginTop:4, borderTop:"1px solid "+T.border }} className="hv">
     &#9998; Custom time for this day
   </div>
 )}
 {shift && shiftOverrides[overrideKey(weekOff,d,emp.id)] && (
   <div onClick={function(e){
     e.stopPropagation();
     var ovKey = overrideKey(weekOff,d,emp.id);
     setShiftOverrides(function(p){ var n={...p}; delete n[ovKey]; return n; });
     supabase.from("shift_overrides").delete()
      .eq("property_id", user.property_id).eq("work_date", dayToISODate(weekOff,d)).eq("employee_id", emp.id)
      .then(function(res){ if (res.error) { console.error("override delete failed:", res.error); showT("Removed locally, but the server save failed","error"); } });
     setSelCell(null); showT("Custom time removed","info");
   }} style={{ display:"flex", alignItems:"center", padding:"6px 10px", borderRadius:7, fontSize:12, color:T.warning, cursor:"pointer" }} className="hv">
     &#8617; Reset to shift default
   </div>
 )}
 {shift && <div onClick={function(e){e.stopPropagation();removeShift(d,emp.id);}} style={{ display:"flex", alignItems:"center", padding:"6px 10px", borderRadius:7, fontSize:12, color:T.danger, cursor:"pointer", marginTop:2, borderTop:"1px solid "+T.border }} className="hv">Remove shift</div>}
 {conflict && !isOvr && <div onClick={function(e){e.stopPropagation();overrule(cKey);setSelCell(null);}} style={{ display:"flex", alignItems:"center", padding:"6px 10px", borderRadius:7, fontSize:12, color:"var(--x5B21B6)", cursor:"pointer", background:"var(--xEDE9FE)", marginTop:4 }}>Overrule conflict</div>}
 {isOvr && <div onClick={function(e){e.stopPropagation();restore(cKey);setSelCell(null);}} style={{ display:"flex", alignItems:"center", padding:"6px 10px", borderRadius:7, fontSize:12, color:T.muted, cursor:"pointer", marginTop:4, borderTop:"1px solid "+T.border }} className="hv">Restore conflict</div>}
 </div>
 )}
 </td>
 );
 })}
 <td style={{ padding:"9px 6px", textAlign:"center" }}>
 <span style={{ fontSize:11, fontWeight:600, color:over?T.danger:hrs>emp.max*.8?T.warning:T.success }}>{hrs}h</span>
 <div style={{ fontSize:9, color:T.faint }}>/{emp.max}h</div>
 </td>
 </tr>
 );
 })}
 </tbody>
 </table>
 </div>
 </div>
 )}
 </div>
 {!isPastWeek && <NeedsYou />}
 </div>
 {conflicts.length > 0 && (
 <div style={{ background:T.warningL, border:"1px solid var(--xFDE68A)", borderRadius:10, padding:14, marginBottom:12 }}>
 <div style={{ color:"var(--x92400E)", fontWeight:600, marginBottom:8, fontSize:13 }}>&#9888; Conflicts - tap a conflicted cell to overrule</div>
 {conflicts.map(function(c,i){
 return (
 <div key={i} style={{ display:"flex", justifyContent:"space-between", alignItems:"center", fontSize:12, color:"var(--xB45309)", padding:"3px 0", borderBottom:i<conflicts.length-1?"1px solid var(--xFDE68A)":"none" }}>
 <span>- {c}</span>
 <button onClick={function(){overrule(c);}} style={{ fontSize:11, color:"var(--x5B21B6)", background:"var(--xEDE9FE)", border:"none", borderRadius:6, padding:"2px 8px", cursor:"pointer" }}>Overrule</button>
 </div>
 );
 })}
 </div>
 )}
 {(function(){
   var weekOvr = overruled.filter(function(c){ return allConflicts.indexOf(c) >= 0; });
   if (!weekOvr.length) return null;
   return (
     <div style={{ border:"1px solid "+T.border, borderRadius:8, background:T.surface }}>
       <button onClick={function(){ setOvrOpen(!ovrOpen); }} aria-expanded={ovrOpen} style={{ width:"100%", minHeight:44, display:"flex", alignItems:"center", justifyContent:"space-between", gap:10, padding:"0 14px", background:"transparent", border:"none", cursor:"pointer", fontFamily:"inherit", color:T.muted, fontSize:12 }}>
         <span style={{ display:"flex", alignItems:"center", gap:8 }}><Icon name="check" size={14} />{weekOvr.length} conflict{weekOvr.length > 1 ? "s" : ""} overruled this week</span>
         <span style={{ color:T.text, fontWeight:600 }}>{ovrOpen ? "Hide" : "Show"}</span>
       </button>
       {ovrOpen && weekOvr.map(function(c){
         return (
           <div key={c} style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, fontSize:12, color:T.muted, padding:"8px 14px", borderTop:"1px solid "+T.border }}>
             <span>{c}</span>
             <button onClick={function(){ restore(c); }} title="Flag this conflict again" style={{ ...GBTN, fontSize:11, padding:"4px 10px" }}>Restore</button>
           </div>
         );
       })}
     </div>
   );
 })()}
 </div>
 )}

 {/* EMPLOYEES */}
 {tab==="employees" && isAdmin && (
 <div>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:16, flexWrap:"wrap", gap:10 }}>
 <div style={{ fontSize:13, color:T.muted }}>{emps.length} team members</div>
 <button onClick={function(){setAddEmpOpen(true);}} style={BTN}>+ Add Employee</button>
 </div>
 {addEmpOpen && (
 <div style={{ ...CARD, marginBottom:18, border:"2px solid "+T.accent }}>
 <div style={{ fontWeight:700, fontSize:15, marginBottom:14 }}>New Employee</div>
 <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:11, marginBottom:11 }} className="two-col">
 <div><label style={LBL}>Full name</label><input value={newEmp.name} onChange={function(e){setNewEmp(function(p){return {...p,name:e.target.value};});}} placeholder="Sarah Chen" style={INP} /></div>
 <div>
 <label style={LBL}>Role / Position</label>
 <input value={newEmp.role} onChange={function(e){setNewEmp(function(p){return {...p,role:e.target.value};});}} placeholder={indRoles[0]} list="role-list" style={INP} />
 <datalist id="role-list">{indRoles.map(function(r){return <option key={r} value={r} />;})}</datalist>
 </div>
 <div><label style={LBL}>Login email</label><input value={newEmp.email} onChange={function(e){setNewEmp(function(p){return {...p,email:e.target.value};});}} placeholder="sarah@co.com" style={INP} /></div>
 <div><label style={LBL}>Password</label><input type="password" value={newEmp.pw} onChange={function(e){setNewEmp(function(p){return {...p,pw:e.target.value};});}} placeholder="Set password" style={INP} /></div>
 </div>
 <div style={{ marginBottom:11 }}>
                    <div style={{ marginBottom:11 }}>
                      <label style={LBL}>Department</label>
                      <select value={newEmp.dept} onChange={function(e){setNewEmp(function(p){return {...p,dept:e.target.value};});}} style={INP}>
                        <option value="">No department</option>
                        {depts.map(function(d){ return <option key={d.id} value={d.id}>{d.name}</option>; })}
                      </select>
                    </div>
 <label style={LBL}>Availability</label>
 <div style={{ display:"flex", gap:5, flexWrap:"wrap" }}>
 {orderedDays().map(function(d) {
 var on = newEmp.avail.indexOf(d)>=0;
 return <button key={d} onClick={function(){setNewEmp(function(p){return {...p,avail:on?p.avail.filter(function(x){return x!==d;}):[...p.avail,d]};});}} style={{ padding:"5px 11px", borderRadius:20, border:"1px solid "+(on?T.accent:T.border), background:on?T.accentL:T.surface, color:on?T.accent:T.muted, fontSize:12, cursor:"pointer" }}>{d}</button>;
 })}
 </div>
 </div>
 <div style={{ display:"flex", gap:11, alignItems:"center", marginBottom:11, flexWrap:"wrap" }}>
 <div style={{ display:"flex", gap:7, alignItems:"center" }}>
 <label style={{ ...LBL, margin:0 }}>Max hrs/week:</label>
 <input type="number" value={newEmp.max} onChange={function(e){setNewEmp(function(p){return {...p,max:Number(e.target.value)};});}} style={{ ...INP, width:65 }} />
 </div>
 <label style={{ display:"flex", alignItems:"center", gap:6, cursor:"pointer", fontSize:13, color:T.muted }}>
 <input type="checkbox" checked={newEmp.isAdmin} onChange={function(e){setNewEmp(function(p){return {...p,isAdmin:e.target.checked};});}} />
 Grant admin access
 </label>
 </div>
 <div style={{ display:"flex", gap:8 }}>
 <button onClick={addEmp} disabled={addingEmp} style={{ ...BTN, opacity:addingEmp?0.6:1, cursor:addingEmp?"default":"pointer" }}>{addingEmp ? "Adding…" : "Add Employee"}</button>
 <button onClick={function(){setAddEmpOpen(false);}} style={GBTN}>Cancel</button>
 </div>
 </div>
 )}
 <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(255px,1fr))", gap:12 }}>
 {emps.map(function(emp) {
 var hrs = weekHours(emp.id, weekSched, shiftDefs);
 var pct = Math.min(100,(hrs/emp.max)*100);
 var acc = accounts.find(function(a){return a.eid===emp.id;});
 return (
 <div key={emp.id} style={CARD}>
 <div style={{ display:"flex", alignItems:"center", gap:9, marginBottom:11 }}>
 <button onClick={function(){setColorPickerFor(colorPickerFor===emp.id?null:emp.id);}} title="Change color" style={{ width:38, height:38, borderRadius:"50%", background:colorFor(emp.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:13, fontWeight:700, color:"white", flexShrink:0, border:"none", cursor:"pointer", padding:0 }}>{initials(emp.name)}</button>
 <div style={{ flex:1 }}>
 <div style={{ fontSize:13, fontWeight:600 }}>{emp.name}</div>
 <div style={{ fontSize:11, color:T.faint, display:"flex", alignItems:"center", gap:4, flexWrap:"wrap" }}>{emp.role||"—"}{(function(){ var dd=depts.find(function(x){return x.id===emp.dept;}); return dd?<span style={{ padding:"1px 6px", borderRadius:20, background:dd.color+"22", color:deptInk(dd.color), fontSize:10, fontWeight:600, marginLeft:2 }}>{dd.name}</span>:null; })()}</div>
 </div>
 <button onClick={function(){setConfirmRm(emp);}} style={{ background:T.dangerL, border:"none", borderRadius:7, padding:"4px 8px", color:T.danger, cursor:"pointer", fontSize:11, fontWeight:600 }}>Remove</button>
 </div>
 {colorPickerFor===emp.id && (
 <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:11, padding:"8px 9px", background:T.bg, borderRadius:7 }}>
 {EMP_COLOR_CHOICES.map(function(c){
 return <button key={c} onClick={function(){setEmpColor(emp,c);}} style={{ width:20, height:20, borderRadius:"50%", background:c, border:emp.color===c?"2px solid "+T.text:"2px solid transparent", cursor:"pointer", padding:0 }} />;
 })}
 </div>
 )}
 {acc && (
 <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", fontSize:11, color:T.faint, marginBottom:10, background:T.bg, borderRadius:7, padding:"5px 9px" }}>
 <span>{acc.email}</span>
 <div style={{ display:"flex", alignItems:"center", gap:5 }}>
 <button onClick={function(){resetPassword(acc);}} style={{ fontSize:10, color:T.muted, background:"transparent", border:"1px solid "+T.border, borderRadius:20, padding:"1px 7px", cursor:"pointer" }}>Reset PW</button>
 <button onClick={function(){toggleAdmin(acc.id);}} style={{ fontSize:10, color:acc.role==="admin"?"var(--x5B21B6)":T.muted, background:acc.role==="admin"?"var(--xEDE9FE)":"transparent", border:"1px solid "+(acc.role==="admin"?"var(--xDDD6FE)":T.border), borderRadius:20, padding:"1px 7px", cursor:"pointer" }}>{acc.role==="admin"?"Admin":"Employee"}</button>
 </div>
 </div>
 )}
 <div style={{ marginBottom:9 }}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:4 }}>
 <span style={{ fontSize:11, color:T.muted }}>Max hrs/week</span>
 <div style={{ display:"flex", alignItems:"center", gap:5 }}>
   <span style={{ fontSize:11, color:hrs>emp.max?T.danger:T.muted }}>{hrs}h /</span>
   <input
     type="number"
     defaultValue={emp.max}
     min={8} max={80} step={4}
     key={"max-"+emp.id}
     onBlur={function(ev){
       var raw = ev.target.value.trim();
       var val = parseInt(raw, 10);
       if (isNaN(val) || val < 8) val = 8;
       if (val > 80) val = 80;
       ev.target.value = val;
       setEmps(function(p){ return p.map(function(e){ return e.id===emp.id?{...e,max:val}:e; }); });
       showT(emp.name.split(" ")[0]+"'s max hours updated to "+val+"h", "info");
       supabase.from("employees").update({ max_hours: val }).eq("id", emp.id).then(function(res){
        if (res.error) console.error("max hours sync failed:", res.error);
       });
     }}
     onKeyDown={function(ev){
       if (ev.key==="Enter") { ev.target.blur(); }
     }}
     style={{ width:56, padding:"4px 6px", borderRadius:6, border:"1px solid "+T.border, fontSize:13, fontWeight:700, color:T.text, textAlign:"center", background:T.surface, outline:"none", fontFamily:"inherit" }}
   />
   <span style={{ fontSize:11, color:T.muted }}>h</span>
   <span style={{ fontSize:10, color:T.faint }}>(tap away to save)</span>
 </div>
 </div>
 <div style={{ height:4, background:T.bg, borderRadius:4, border:"1px solid "+T.border }}>
 <div style={{ height:"100%", width:pct+"%", borderRadius:4, background:pct>100?T.danger:pct>80?T.warning:T.accent, transition:"width .4s" }} />
 </div>
 </div>
 <div style={{ marginBottom:2 }}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:6 }}>
   <div style={{ fontSize:9, color:T.faint, fontWeight:600, textTransform:"uppercase", letterSpacing:"0.05em" }}>Availability</div>
   <button onClick={function(){ setShiftAvailEmp(emp.id); }} style={{ fontSize:10, color:T.accent, background:T.accentL, border:"1px solid rgba(200,75,49,0.2)", borderRadius:20, padding:"2px 8px", cursor:"pointer", fontWeight:600, fontFamily:"inherit" }}>&#9998; Edit shifts</button>
 </div>
 <div style={{ display:"flex", gap:3, flexWrap:"wrap" }}>
 {orderedDays().map(function(d){
   var avail = emp.avail.indexOf(d)>=0;
   var shiftWins = emp.shiftAvail && emp.shiftAvail[d];
   var hasRestriction = avail && shiftWins && shiftWins.length > 0 && shiftWins.length < shiftDefs.length;
   return (
     <div key={d} style={{ display:"flex", flexDirection:"column", alignItems:"center", gap:2 }}>
       <button onClick={function(){
         var newAvail = avail ? emp.avail.filter(function(x){return x!==d;}) : emp.avail.concat([d]);
         setEmps(function(p){ return p.map(function(e){
           if (e.id!==emp.id) return e;
           return {...e, avail:newAvail};
         }); });
         supabase.from("employees").update({ avail: newAvail }).eq("id", emp.id).then(function(res){
          if (res.error) console.error("avail sync failed:", res.error);
         });
       }} style={{ padding:"3px 7px", borderRadius:20, fontSize:9, fontWeight:600, background:avail?T.accentL:T.bg, color:avail?T.accent:T.faint, border:"1px solid "+(avail?"rgba(200,75,49,0.3)":T.border), cursor:"pointer", fontFamily:"inherit" }}>{d}</button>
       {hasRestriction && <div style={{ width:4, height:4, borderRadius:"50%", background:T.warning }} title="Shift restrictions set" />}
     </div>
   );
 })}
 </div>
 </div>
 </div>
 );
 })}
 </div>
 </div>
 )}


            {/* DEPARTMENTS */}
            {tab==="depts" && isAdmin && (function(){
              var DEPT_COLORS = ["#1A1714","#10B981","#F59E0B","#EF4444","#2E2A26","#3B82F6","#EC4899","#14B8A6"];
              return (
                <div>
                  <div style={{ marginBottom:14 }}>
                    <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>Departments</h2>
                    <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>Create departments, assign staff, and link teams that work together. Linked teams can see each other in the "Who's Working" view.</p>
                  </div>
                  <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(280px,1fr))", gap:12 }}>
                    {depts.map(function(dept){
                      var deptEmps = emps.filter(function(e){ return e.dept===dept.id; });
                      return (
                        <div key={dept.id} style={{ ...CARD, borderLeft:"3px solid "+dept.color }}>
                          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10 }}>
                            <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                              <div style={{ width:10, height:10, borderRadius:"50%", background:dept.color }} />
                              <span style={{ fontWeight:700, fontSize:15 }}>{dept.name}</span>
                              <span style={{ fontSize:11, color:T.faint }}>{deptEmps.length} staff</span>
                            </div>
                            {depts.length > 1 && <button onClick={function(){
                              setDepts(function(p){ return p.filter(function(d){return d.id!==dept.id;}); });
                              setEmps(function(p){ return p.map(function(e){ return e.dept===dept.id?{...e,dept:""}:e; }); });
                              showT(dept.name+" removed","info");
                              supabase.from("employees").update({ dept_id: null }).eq("dept_id", dept.id).then(function(res){
                               if (res.error) console.error("clearing dept from employees failed:", res.error);
                              });
                              supabase.from("departments").delete().eq("id", dept.id).then(function(res){
                               if (res.error) console.error("department delete failed:", res.error);
                              });
                            }} style={{ ...GBTN, padding:"4px 8px", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Remove</button>}
                          </div>
                          <div style={{ display:"flex", flexWrap:"wrap", gap:5, marginBottom:12 }}>
                            {deptEmps.length===0 && <span style={{ fontSize:12, color:T.faint }}>No staff yet — assign dept on employee card</span>}
                            {deptEmps.map(function(e){ return <span key={e.id} style={{ padding:"2px 8px", borderRadius:20, background:dept.color+"22", color:deptInk(dept.color), fontSize:11, fontWeight:600 }}>{e.name.split(" ")[0]}</span>; })}
                          </div>
                          <div>
                            <label style={{ ...LBL, marginBottom:8 }}>Linked departments (staff see each other)</label>
                            <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
                              {depts.filter(function(d){return d.id!==dept.id;}).map(function(other){
                                var linked = dept.linked && dept.linked.indexOf(other.id)>=0;
                                return (
                                  <div key={other.id} onClick={function(){
                                    var nl = linked ? (dept.linked||[]).filter(function(x){return x!==other.id;}) : (dept.linked||[]).concat([other.id]);
                                    setDepts(function(p){ return p.map(function(d){
                                      if (d.id!==dept.id) return d;
                                      return {...d, linked:nl};
                                    }); });
                                    supabase.from("departments").update({ linked: nl }).eq("id", dept.id).then(function(res){
                                     if (res.error) console.error("dept linked sync failed:", res.error);
                                    });
                                  }} style={{ display:"flex", alignItems:"center", gap:8, padding:"7px 10px", borderRadius:8, background:linked?(other.color+"15"):T.bg, border:"1px solid "+(linked?other.color:T.border), cursor:"pointer" }}>
                                    <div style={{ width:8, height:8, borderRadius:"50%", background:other.color }} />
                                    <span style={{ fontSize:13, color:linked?other.color:T.muted, fontWeight:linked?600:400 }}>{other.name}</span>
                                    <span style={{ marginLeft:"auto", fontSize:11, color:linked?other.color:T.faint }}>{linked?"Linked ✓":"Tap to link"}</span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    <div style={{ ...CARD, border:"2px dashed "+T.border, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", padding:28, gap:12 }}>
                      <div style={{ fontSize:13, fontWeight:600, color:T.muted, marginBottom:4 }}>Add Department</div>
                      <input value={newDeptName} onChange={function(e){setNewDeptName(e.target.value);}} placeholder="e.g. Front Desk" style={{ ...INP, textAlign:"center" }} />
                      <button onClick={function(){
                        var nm = newDeptName.trim();
                        if (!nm) { showT("Name required","error"); return; }
                        var colors = ["#1A1714","#10B981","#F59E0B","#EF4444","#2E2A26","#3B82F6","#EC4899","#14B8A6"];
                        var col = colors[depts.length % colors.length];
                        var id  = nm.toLowerCase().replace(/[^a-z0-9]+/g,"-") + "_" + Date.now();
                        setDepts(function(p){ return p.concat([{id:id,name:nm,color:col,linked:[]}]); });
                        setNewDeptName("");
                        showT(nm+" department created");
                        supabase.from("departments").insert({ id:id, property_id:user.property_id, name:nm, color:col, linked:[] }).then(function(res){
                         if (res.error) { console.error("department insert failed:", res.error); showT("Saved locally, but the server save failed","error"); }
                        });
                      }} style={{ ...BTN, width:"100%" }}>+ Add Department</button>
                    </div>
                  </div>
                </div>
              );
            })()}

 {/* OPEN SHIFTS admin */}
 {tab==="openShifts" && isAdmin && (
 <div>
 <div style={{ display:"grid", gridTemplateColumns:"360px 1fr", gap:20, marginBottom:24 }} className="two-col">
 <div style={CARD}>
 <div style={{ fontWeight:700, fontSize:15, marginBottom:14 }}>Post an Open Shift</div>
 <div style={{ marginBottom:11 }}><label style={LBL}>Day · {weekLabel}</label><select value={openForm.day} onChange={function(e){setOpenForm(function(p){return {...p,day:e.target.value};});}} style={INP}>{orderedDays().map(function(d){return <option key={d}>{d}</option>;})}</select></div>
 <div style={{ marginBottom:11 }}><label style={LBL}>Shift</label><select value={openForm.shift} onChange={function(e){setOpenForm(function(p){return {...p,shift:e.target.value};});}} style={INP}>{shiftDefs.map(function(s){return <option key={s.id} value={s.id}>{s.label} ({to12(s.start)}-{to12(s.end)})</option>;})}</select></div>
 <div style={{ marginBottom:11 }}><label style={LBL}>Role needed</label><input value={openForm.role} onChange={function(e){setOpenForm(function(p){return {...p,role:e.target.value};});}} placeholder="Any role" list="role-list2" style={INP} /><datalist id="role-list2">{indRoles.map(function(r){return <option key={r} value={r} />;})}</datalist></div>
 <div style={{ marginBottom:16 }}><label style={LBL}>Note</label><input value={openForm.note} onChange={function(e){setOpenForm(function(p){return {...p,note:e.target.value};});}} placeholder="Details for employees" style={INP} /></div>
 <button onClick={postOpen} style={{ ...BTN, width:"100%" }}>Post Open Shift</button>
 </div>
 <div>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:12 }}>Posted Shifts</div>
 {opens.length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13 }}>No open shifts posted yet</div>}
 <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
 {opens.map(function(s){
 var isOpen = s.status === "open";
 var inView = s.workDate >= weekStartIso && s.workDate <= weekEndIso;
 var panelOpen = inView && availPanel === s.id;
 var availEmps = emps.filter(function(e){ return e.avail.indexOf(s.day) >= 0; });
 var alreadyScheduled = availEmps.filter(function(e){ return weekSched[s.day] && weekSched[s.day][e.id]; });
 var freeEmps = availEmps.filter(function(e){ return !weekSched[s.day] || !weekSched[s.day][e.id]; });
 return (
 <div key={s.id} style={{ ...CARD, border:"1px solid "+(panelOpen?T.accent:T.border), transition:"border-color .2s" }}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:9 }}>
 <div>
 <div style={{ display:"flex", gap:6, marginBottom:5, flexWrap:"wrap" }}>
 <span style={{ padding:"3px 9px", borderRadius:20, background:T.accentL, color:T.accent, fontSize:12, fontWeight:600 }}>{openDateLabel(s)}</span>
 <span style={{ padding:"3px 9px", borderRadius:20, background:shiftColor(s.shift).bg, color:shiftColor(s.shift).text, fontSize:12, fontWeight:600 }}>{s.shift}</span>
 {s.role && <span style={{ padding:"3px 9px", borderRadius:20, background:T.bg, color:T.muted, fontSize:12 }}>{s.role}</span>}
 </div>
 {s.claimedBy && <div style={{ fontSize:12, color:T.muted }}>Claimed by: <strong>{s.claimedName}</strong></div>}
 {s.note && <div style={{ fontSize:11, color:T.faint, marginTop:3 }}>{s.note}</div>}
 </div>
 <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
 {s.status==="pending_approval" ? (
 <>
 <button onClick={function(){approveOpen(s);}} style={{ ...BTN, padding:"6px 12px", fontSize:12 }}>Approve</button>
 <button onClick={function(){declineOpen(s.id);}} style={{ ...GBTN, padding:"6px 12px", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Decline</button>
 </>
 ) : isOpen ? (
 <div style={{ display:"flex", gap:6, alignItems:"center" }}>
 {!inView ? (
 <button onClick={function(){ setWeekOff(weekOffForDate(s.workDate)); setAvailPanel(s.id); }} style={{ ...GBTN, padding:"4px 12px", fontSize:11 }}>Go to that week</button>
 ) : <button onClick={function(){ setAvailPanel(panelOpen ? null : s.id); }} style={{ padding:"4px 12px", borderRadius:20, fontSize:11, fontWeight:600, background:panelOpen?T.accent:T.accentL, color:panelOpen?"white":T.accent, border:"1px solid "+(panelOpen?T.accent:"var(--xF0A898)"), cursor:"pointer", transition:"all .15s" }}>
 {panelOpen ? "Hide" : "Open - See who's free"}
 </button>}
 <button onClick={function(){removeOpen(s.id);setAvailPanel(null);}} style={{ ...GBTN, padding:"4px 10px", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Remove</button>
 </div>
 ) : (
 <div style={{ display:"flex", gap:6, alignItems:"center" }}>
 <span style={{ padding:"3px 9px", borderRadius:20, fontSize:11, fontWeight:600, background:T.successL, color:T.success }}>Filled</span>
 <button onClick={function(){removeOpen(s.id);}} style={{ ...GBTN, padding:"4px 10px", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Remove</button>
 </div>
 )}
 </div>
 </div>

 {panelOpen && (
 <div style={{ marginTop:14, borderTop:"1px solid "+T.border, paddingTop:14, animation:"fadeIn .2s" }}>
 <div style={{ fontSize:12, fontWeight:700, color:T.text, marginBottom:10 }}>
 Who can cover this shift on {s.day}?
 </div>
 {freeEmps.length === 0 && availEmps.length === 0 && (
 <div style={{ fontSize:13, color:T.faint, padding:"10px 0" }}>No employees available on {s.day}.</div>
 )}
 {freeEmps.length > 0 && (
 <div style={{ marginBottom:12 }}>
 <div style={{ fontSize:11, fontWeight:600, color:T.success, textTransform:"uppercase", letterSpacing:"0.05em", marginBottom:7 }}>Free - not yet scheduled</div>
 <div style={{ display:"flex", flexDirection:"column", gap:7 }}>
 {freeEmps.map(function(e){
 return (
 <div key={e.id} style={{ display:"flex", alignItems:"center", justifyContent:"space-between", padding:"8px 12px", background:T.successL, borderRadius:9, border:"1px solid var(--x6EE7B7)" }}>
 <div style={{ display:"flex", alignItems:"center", gap:9 }}>
 <div style={{ width:28, height:28, borderRadius:"50%", background:colorFor(e.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:10, fontWeight:700, color:"white", flexShrink:0 }}>{initials(e.name)}</div>
 <div>
 <div style={{ fontSize:13, fontWeight:600, color:T.text }}>{e.name}</div>
 <div style={{ fontSize:11, color:T.muted }}>{e.role}</div>
 </div>
 </div>
 <button onClick={function(){
 assignShift(s.day, e.id, s.shift);
 fillOpen(s, e);
 setAvailPanel(null);
 showT(e.name+" assigned to "+s.shift+" on "+s.day);
 }} style={{ ...BTN, padding:"5px 13px", fontSize:12 }}>Assign</button>
 </div>
 );
 })}
 </div>
 </div>
 )}
 {alreadyScheduled.length > 0 && (
 <div>
 <div style={{ fontSize:11, fontWeight:600, color:T.warning, textTransform:"uppercase", letterSpacing:"0.05em", marginBottom:7 }}>Already scheduled that day</div>
 <div style={{ display:"flex", flexDirection:"column", gap:7 }}>
 {alreadyScheduled.map(function(e){
 return (
 <div key={e.id} style={{ display:"flex", alignItems:"center", justifyContent:"space-between", padding:"8px 12px", background:T.warningL, borderRadius:9, border:"1px solid var(--xFDE68A)" }}>
 <div style={{ display:"flex", alignItems:"center", gap:9 }}>
 <div style={{ width:28, height:28, borderRadius:"50%", background:colorFor(e.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:10, fontWeight:700, color:"white", flexShrink:0 }}>{initials(e.name)}</div>
 <div>
 <div style={{ fontSize:13, fontWeight:600, color:T.text }}>{e.name}</div>
 <div style={{ fontSize:11, color:T.muted }}>{e.role} - already on {weekSched[s.day] && weekSched[s.day][e.id]}</div>
 </div>
 </div>
 <button onClick={function(){
 assignShift(s.day, e.id, s.shift);
 fillOpen(s, e);
 setAvailPanel(null);
 showT(e.name+" assigned (overrides existing shift)","info");
 }} style={{ ...GBTN, padding:"5px 13px", fontSize:12, color:T.warning, borderColor:"var(--xFDE68A)" }}>Override</button>
 </div>
 );
 })}
 </div>
 </div>
 )}
 </div>
 )}
 </div>
 );
 })}
 </div>
 </div>
 </div>
 </div>
 )}

 {/* REQUESTS */}
 {tab==="requests" && isAdmin && (
 <div>
 <div style={{ display:"flex", gap:4, background:T.bg, border:"1px solid "+T.border, borderRadius:10, padding:4, width:"fit-content", marginBottom:18 }}>
  {[["current","Current"],["history","History"]].map(function(o){
   var on = reqView===o[0];
   return <button key={o[0]} onClick={function(){ setReqView(o[0]); }} style={{ border:"none", borderRadius:7, padding:"7px 16px", fontSize:13, fontWeight:on?700:500, fontFamily:"inherit", cursor:"pointer", background:on?T.surface:"transparent", color:on?T.text:T.muted, boxShadow:on?"0 1px 2px rgba(0,0,0,0.08)":"none" }}>{o[1]}{o[0]==="history" && (pastPtos.length+pastSwaps.length) > 0 ? " ("+(pastPtos.length+pastSwaps.length)+")" : ""}</button>;
  })}
 </div>
 {reqView==="current" ? (<>
 <div style={{ marginBottom:18 }}>
  {!adminPtoOpen ? (
   <button onClick={function(){ setAdminPto({ eid:String(user.eid||""), type:PTO_TYPES[0], start:"", end:"", note:"" }); setAdminPtoOpen(true); }} style={{ ...GBTN, fontSize:13, padding:"8px 14px", color:T.text }}>+ Add time off</button>
  ) : (
   <div style={{ ...CARD, border:"1px solid "+T.border }}>
    <div style={{ fontSize:14, fontWeight:700, marginBottom:4 }}>Add time off</div>
    <div style={{ fontSize:12, color:T.muted, marginBottom:14, lineHeight:1.5 }}>Saved as approved right away. That person won't be scheduled on these days, including by Auto-Generate.</div>
    <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit, minmax(160px, 1fr))", gap:10, marginBottom:10 }}>
     <div><label style={LBL}>Who</label>
      <select value={adminPto.eid} onChange={function(e){ setAdminPto({ ...adminPto, eid:e.target.value }); }} style={INP}>
       <option value="">Select…</option>
       {emps.slice().sort(function(a,b){ return String(a.name).localeCompare(String(b.name)); }).map(function(e){ return <option key={e.id} value={e.id}>{e.name}{Number(e.id)===Number(user.eid)?" (you)":""}</option>; })}
      </select></div>
     <div><label style={LBL}>Type</label>
      <select value={adminPto.type} onChange={function(e){ setAdminPto({ ...adminPto, type:e.target.value }); }} style={INP}>{PTO_TYPES.map(function(t){ return <option key={t}>{t}</option>; })}</select></div>
     <div><label style={LBL}>First day off</label>
      <input type="date" value={adminPto.start} onChange={function(e){ setAdminPto({ ...adminPto, start:e.target.value, end:(adminPto.end && adminPto.end >= e.target.value) ? adminPto.end : e.target.value }); }} style={INP} /></div>
     <div><label style={LBL}>Last day off</label>
      <input type="date" value={adminPto.end} min={adminPto.start||undefined} onChange={function(e){ setAdminPto({ ...adminPto, end:e.target.value }); }} style={INP} /></div>
    </div>
    <div style={{ marginBottom:12 }}><label style={LBL}>Note (optional)</label>
     <input value={adminPto.note} onChange={function(e){ setAdminPto({ ...adminPto, note:e.target.value }); }} placeholder="e.g. Family trip" style={INP} /></div>
    <div style={{ display:"flex", gap:8 }}>
     <button onClick={addAdminPTO} disabled={adminPtoSaving} style={{ ...BTN, opacity:adminPtoSaving?0.6:1 }}>{adminPtoSaving ? "Saving…" : "Add time off"}</button>
     <button onClick={function(){ setAdminPtoOpen(false); }} style={GBTN}>Cancel</button>
    </div>
   </div>
  )}
 </div>
 {callins.length > 0 && (
 <div style={{ marginBottom:24 }}>
 <div style={{ fontSize:13, fontWeight:600, color:T.danger, marginBottom:10 }}>Attendance Notices</div>
 <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
 {callins.map(function(c){
 return (
 <div key={c.id} style={CARD}>
 <div style={{ display:"flex", justifyContent:"space-between", flexWrap:"wrap", gap:9 }}>
 <div>
 <div style={{ fontWeight:600, fontSize:13, marginBottom:4 }}>{empName(c.eid, c.ename)}</div>
 <span style={{ padding:"2px 8px", borderRadius:20, background:T.dangerL, color:T.danger, fontSize:11, fontWeight:600 }}>{c.type}</span>
 {c.note && <div style={{ fontSize:12, color:T.muted, marginTop:5 }}>{c.note}</div>}
 <div style={{ fontSize:10, color:T.faint, marginTop:4 }}>{fmtAgo(c.ts)}</div>
 </div>
 <div style={{ display:"flex", gap:6, flexWrap:"wrap", alignItems:"flex-start" }}>
 {c.workDate >= isoDate(new Date()) && <button onClick={function(){ openCoverage(c); }} style={{ ...BTN, fontSize:12, padding:"5px 12px", minHeight:0 }}>{cover && cover.id===c.id ? "Close" : "Find coverage"}</button>}
 <button onClick={function(){ackCallin(c.id);}} style={{ ...GBTN, fontSize:12, padding:"5px 12px", color:c.status==="acknowledged"?T.success:T.muted }}>{c.status==="acknowledged"?"\u2713 Acknowledged":"Acknowledge"}</button>
 </div>
 </div>
 {cover && cover.id===c.id && (
  <div style={{ marginTop:12, paddingTop:12, borderTop:"1px solid "+T.border }}>
   {cover.state==="loading" && <div style={{ fontSize:13, color:T.faint }}>Checking who's free…</div>}
   {cover.state==="error" && <div style={{ fontSize:13, color:T.danger }}>{cover.msg}</div>}
   {cover.state==="noshift" && <div style={{ fontSize:13, color:T.muted }}>{empName(c.eid, c.ename)} isn't scheduled on {cover.day} {auditDay(cover.date)}, so there's nothing to cover.</div>}
   {cover.state==="ready" && (
    <div>
     <div style={{ fontSize:12, color:T.muted, marginBottom:10 }}>Covering <strong style={{ color:T.text }}>{cover.shift}</strong> · {cover.day} {auditDay(cover.date)} · {cover.need}h</div>
     {cover.picks.length===0 && <div style={{ fontSize:13, color:T.faint, marginBottom:10 }}>Nobody is free, available and under their max hours.</div>}
     <div style={{ display:"flex", flexDirection:"column", gap:6 }}>
      {cover.picks.map(function(p, i){
       return (
        <div key={p.emp.id} style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, padding:"8px 10px", border:"1px solid "+(i===0?"var(--x6EE7B7)":T.border), background:i===0?T.successL:"transparent" }}>
         <div style={{ minWidth:0 }}>
          <div style={{ fontSize:13, fontWeight:600, color:T.text }}>{p.emp.name}{i===0 && <span style={{ fontSize:10, color:T.success, marginLeft:6, fontWeight:700 }}>BEST FIT</span>}</div>
          <div style={{ fontSize:11, color:T.muted }}>{p.emp.role} · {Math.round(p.hours*10)/10}h this week → {Math.round((p.hours+cover.need)*10)/10}h of {p.emp.max||40}</div>
         </div>
         <button onClick={function(){ assignCoverage(c, p.emp); }} style={{ ...BTN, fontSize:12, padding:"5px 12px", minHeight:0, flexShrink:0 }}>Assign</button>
        </div>
       );
      })}
     </div>
     {cover.others.length > 0 && (
      <div style={{ marginTop:10, fontSize:11, color:T.faint, lineHeight:1.6 }}>
       Not suggested: {cover.others.map(function(o){ return o.emp.name.split(" ")[0]+" ("+o.why+")"; }).join(", ")}
      </div>
     )}
     <button onClick={function(){ postCoverageAsOpen(c); }} style={{ ...GBTN, width:"100%", marginTop:10, fontSize:12 }}>Post as open shift instead</button>
    </div>
   )}
  </div>
 )}
 </div>
 );
 })}
 </div>
 </div>
 )}
 {curPtos.length > 0 && (
 <div style={{ marginBottom:24 }}>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:10 }}>Time Off Requests</div>
 <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
 {curPtos.map(function(req){
 return (
 <div key={req.id} style={{ ...CARD, border:"1px solid "+(req.status==="approved"?"var(--x6EE7B7)":req.status==="rejected"?"var(--xFCA5A5)":T.border) }}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:9 }}>
 <div>
 <div style={{ fontWeight:600, fontSize:14, marginBottom:6 }}>{empName(req.eid, req.ename)}</div>
 <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
 <span style={{ padding:"3px 9px", borderRadius:20, background:"var(--xEDE9FE)", color:"var(--x5B21B6)", fontSize:12, fontWeight:500 }}>{req.type}</span>
 <span style={{ padding:"3px 9px", borderRadius:20, background:T.accentL, color:T.accent, fontSize:12, fontWeight:500 }}>{fmtReqDate(req.startDate)}{req.endDate&&req.endDate!==req.startDate?" to "+fmtReqDate(req.endDate):""}</span>
 </div>
 {req.note && <div style={{ marginTop:6, fontSize:12, color:T.muted }}>{req.note}</div>}
 </div>
 <div style={{ display:"flex", gap:7, alignItems:"center", flexWrap:"wrap" }}>
 {req.status==="pending" ? (
 <>
 <button onClick={function(){setPTOStatus(req.id,"approved");}} style={{ ...BTN, background:T.success, padding:"7px 14px", fontSize:12 }}>Approve</button>
 <button onClick={function(){setPTOStatus(req.id,"rejected");}} style={{ ...GBTN, padding:"7px 14px", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Decline</button>
 </>
 ) : (
 <div style={{ display:"flex", gap:6, alignItems:"center", flexWrap:"wrap", justifyContent:"flex-end" }}>
 <Badge status={req.status} />
 {req.status==="approved" && (cancelPtoId===req.id ? (
  <>
   <button onClick={function(){ setCancelPtoId(null); setPTOStatus(req.id,"cancelled"); }} style={{ fontSize:11, color:"white", background:T.danger, border:"none", borderRadius:6, padding:"3px 9px", cursor:"pointer", fontWeight:600 }}>Yes, cancel it</button>
   <button onClick={function(){ setCancelPtoId(null); }} style={{ fontSize:11, color:T.muted, background:"none", border:"1px solid "+T.border, borderRadius:6, padding:"2px 8px", cursor:"pointer" }}>Keep</button>
  </>
 ) : (
  <button onClick={function(){ setCancelPtoId(req.id); }} style={{ fontSize:11, color:T.danger, background:"none", border:"1px solid var(--xFCA5A5)", borderRadius:6, padding:"2px 8px", cursor:"pointer" }}>Cancel time off</button>
 ))}
 {req.status!=="approved" && <button onClick={function(){setPTOStatus(req.id,"pending");}} style={{ fontSize:11, color:T.muted, background:"none", border:"1px solid "+T.border, borderRadius:6, padding:"2px 8px", cursor:"pointer" }}>Reopen</button>}
 </div>
 )}
 </div>
 </div>
 </div>
 );
 })}
 </div>
 </div>
 )}
 <div>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:10 }}>Shift Swap Requests</div>
 <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
 {curSwaps.map(function(req){
 return (
 <div key={req.id} style={{ ...CARD, border:"1px solid "+(req.status==="approved"?"var(--x6EE7B7)":req.status==="rejected"?"var(--xFCA5A5)":T.border) }}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", flexWrap:"wrap", gap:9 }}>
 <div>
 <div style={{ display:"flex", alignItems:"center", gap:7, marginBottom:6 }}>
 <span style={{ fontWeight:600, fontSize:13 }}>{empName(req.fromId, req.from)}</span>
 <span style={{ color:T.faint }}>&#8594;</span>
 <span style={{ fontWeight:600, fontSize:13 }}>{empName(req.toId, req.to)}</span>
 </div>
 <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>
 <span style={{ padding:"2px 8px", borderRadius:20, background:T.accentL, color:T.accent, fontSize:11, fontWeight:500 }}>{req.workDate ? fmtReqDate(req.workDate) : req.day}</span>
 <span style={{ padding:"2px 8px", borderRadius:20, background:shiftColor(req.shift).bg, color:shiftColor(req.shift).text, fontSize:11 }}>{(function(){ var _sd=shiftDefs.find(function(d){return d.id===req.shift;}); return _sd?(_sd.label+" "+to12(_sd.start)+"-"+to12(_sd.end)):req.shift; })()}</span>
 </div>
 {req.reason && <div style={{ marginTop:5, fontSize:12, color:T.muted }}>{req.reason}</div>}
 </div>
 <div style={{ display:"flex", gap:6, alignItems:"center", flexWrap:"wrap" }}>
 {req.status==="pending" ? (
 <>
 <button onClick={function(){approveSwap(req);}} style={{ ...BTN, padding:"7px 14px", fontSize:12 }}>Approve</button>
 <button onClick={function(){setSwapStatus(req.id,"rejected");}} style={{ ...GBTN, padding:"7px 14px", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)" }}>Decline</button>
 </>
 ) : (
 <div style={{ display:"flex", gap:6, alignItems:"center" }}>
 <Badge status={req.status} />
 {req.status!=="approved" && <button onClick={function(){setSwapStatus(req.id,"pending");}} style={{ fontSize:11, color:T.muted, background:"none", border:"1px solid "+T.border, borderRadius:6, padding:"2px 8px", cursor:"pointer" }}>Reopen</button>}
 </div>
 )}
 </div>
 </div>
 </div>
 );
 })}
 {curSwaps.length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:28 }}>No upcoming swap requests</div>}
 </div>
 </div>
 </>) : (function(){
  // HISTORY — every request whose date has passed. Kept forever.
  var rows = pastPtos.map(function(r){
   return { key:"p"+r.id, kind:"Time off", date:ptoLastDay(r), sortDate:r.startDate||"",
    when: fmtReqDate(r.startDate)+(r.endDate&&r.endDate!==r.startDate?" to "+fmtReqDate(r.endDate):""),
    who: empName(r.eid, r.ename), eids:[r.eid], detail:r.type, note:r.note,
    status: r.status==="pending" ? "expired" : r.status };
  }).concat(pastSwaps.map(function(r){
   var sd = shiftDefs.find(function(d){return d.id===r.shift;});
   return { key:"s"+r.id, kind:"Shift swap", date:r.workDate, sortDate:r.workDate||"",
    when: fmtReqDate(r.workDate),
    who: empName(r.fromId, r.from)+" \u2192 "+empName(r.toId, r.to), eids:[r.fromId, r.toId],
    detail: sd ? (sd.label+" "+to12(sd.start)+"-"+to12(sd.end)) : r.shift, note:r.reason,
    status: r.status==="pending" ? "expired" : r.status };
  }));
  if (histEmp) rows = rows.filter(function(r){ return r.eids.some(function(id){ return String(id)===String(histEmp); }); });
  rows.sort(function(a,b){ return a.sortDate < b.sortDate ? 1 : a.sortDate > b.sortDate ? -1 : 0; });
  return (
   <div>
    <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:10, marginBottom:12 }}>
     <div style={{ fontSize:12, color:T.muted, lineHeight:1.5 }}>Requests move here once their date has passed. Anything still pending by then is marked Expired.</div>
     <select value={histEmp} onChange={function(e){ setHistEmp(e.target.value); }} style={{ ...INP, width:"auto", padding:"6px 10px", fontSize:12 }}>
      <option value="">All employees</option>
      {emps.slice().sort(function(a,b){ return String(a.name).localeCompare(String(b.name)); }).map(function(e){ return <option key={e.id} value={e.id}>{e.name}</option>; })}
     </select>
    </div>
    <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
     {rows.map(function(r){
      return (
       <div key={r.key} style={{ ...CARD, padding:"12px 16px", display:"flex", justifyContent:"space-between", alignItems:"center", gap:10, flexWrap:"wrap" }}>
        <div style={{ minWidth:0 }}>
         <div style={{ fontWeight:600, fontSize:13 }}>{r.who}</div>
         <div style={{ fontSize:12, color:T.muted, marginTop:3 }}>{r.kind} · {r.when}{r.detail ? " · "+r.detail : ""}</div>
         {r.note && <div style={{ fontSize:12, color:T.faint, marginTop:3 }}>{r.note}</div>}
        </div>
        <Badge status={r.status} />
       </div>
      );
     })}
     {rows.length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:28 }}>{histEmp ? "No past requests for this employee" : "No past requests yet"}</div>}
    </div>
   </div>
  );
 })()}
 </div>
 )}

 {/* SHIFT TYPES */}
 {tab==="shifts" && isAdmin && (
 <div>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:18, flexWrap:"wrap", gap:10 }}>
 <div>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>Shift Types</h2>
 <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>Edit existing shifts or add new ones. Drag the &#10303; handle to change the order everywhere shifts are listed.</p>
 </div>
 <button onClick={function(){setAddingShift(true);setNewShift({label:"",start:"09:00",end:"17:00",color:"Day 9-5"});}} style={BTN}>+ Add Shift</button>
 </div>

 {addingShift && (
 <div style={{ ...CARD, border:"2px solid "+T.accent, marginBottom:20, animation:"fadeIn .2s" }}>
 <div style={{ fontWeight:700, fontSize:15, marginBottom:14 }}>New Shift Type</div>
 <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:11, marginBottom:14 }} className="two-col time-grid">
 <div><label style={LBL}>Shift name</label><input value={newShift.label} onChange={function(e){setNewShift(function(p){return {...p,label:e.target.value};});}} placeholder="e.g. Split Shift" style={INP} /></div>
 <div><label style={LBL}>Start time</label><input type="time" value={newShift.start} onChange={function(e){setNewShift(function(p){return {...p,start:e.target.value};});}} style={TINP} /></div>
 <div><label style={LBL}>End time</label><input type="time" value={newShift.end} onChange={function(e){setNewShift(function(p){return {...p,end:e.target.value};});}} style={TINP} /></div>
 </div>
 <label style={{ display:"flex", alignItems:"center", gap:8, fontSize:13, color:T.text, marginBottom:14, cursor:"pointer" }}>
  <input type="checkbox" checked={!!newShift.paidLunch} onChange={function(e){ var v=e.target.checked; setNewShift(function(p){return {...p,paidLunch:v};}); }} />
  Paid lunch <span style={{ color:T.faint, fontSize:12 }}>(don't take 30 min off this shift's hours)</span>
 </label>
 <div style={{ marginBottom:16 }}>
 <label style={LBL}>Color theme</label>
 <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
 {["Morning 6-2","Day 9-5","Evening 2-10","Night 10-6"].map(function(cid){
 var sc = SC[cid];
 return (
 <button key={cid} onClick={function(){setNewShift(function(p){return {...p,color:cid};});}} style={{ display:"flex", alignItems:"center", gap:6, padding:"6px 12px", borderRadius:20, border:"2px solid "+(newShift.color===cid?sc.dot:T.border), background:newShift.color===cid?sc.bg:T.surface, cursor:"pointer" }}>
 <div style={{ width:10, height:10, borderRadius:"50%", background:sc.dot }} />
 <span style={{ fontSize:12, color:sc.text, fontWeight:newShift.color===cid?600:400 }}>{cid}</span>
 </button>
 );
 })}
 </div>
 </div>
 <div style={{ display:"flex", gap:8 }}>
 <button onClick={function(){
 if (!newShift.label.trim()) { showT("Shift name required","error"); return; }
 var sc = SC[newShift.color] || SC["Day 9-5"];
 var id = newShift.label.trim();
 setShiftDefs(function(p){ return p.concat([{id:id, label:newShift.label.trim(), start:newShift.start, end:newShift.end, color:newShift.color, paidLunch:!!newShift.paidLunch}]); });
 setAddingShift(false);
 showT(newShift.label+" shift added");
 supabase.from("shift_defs").insert({ id:id, property_id:user.property_id, label:newShift.label.trim(), start_time:newShift.start, end_time:newShift.end, color:newShift.color, paid_lunch:!!newShift.paidLunch, sort_order:shiftDefs.length }).then(function(res){
  if (res.error) { console.error("shift_defs insert failed:", res.error); showT("Saved locally, but the server save failed","error"); }
 });
 }} style={BTN}>Save New Shift</button>
 <button onClick={function(){setAddingShift(false);}} style={GBTN}>Cancel</button>
 </div>
 </div>
 )}

 <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(260px,1fr))", gap:14, marginBottom:20 }}>
 {(function(){
   // While dragging: the list shows the order you'd get if you let go now, with a
   // dashed gap where the card will land, and a copy of the card follows your finger.
   var dr = shiftDrag;
   var order = shiftDefs.map(function(s, i){ return i; });
   if (dr) { var mv = order.splice(dr.from, 1)[0]; order.splice(dr.over, 0, mv); }
   function hours(s){ var sp=s.start.split(":"); var ep=s.end.split(":"); var h=(parseInt(ep[0])*60+parseInt(ep[1]))-(parseInt(sp[0])*60+parseInt(sp[1])); if(h<=0)h+=1440; var clock=Math.round(h/60*10)/10; var paid=paidHours(h/60, s.paidLunch); return clock+" hours · "+paid+" paid"+(s.paidLunch?" (paid lunch)":""); }
   function body(s, i, handle){
     var c = shiftColor(s.id);
     return (
       <>
       <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10 }}>
         <div style={{ display:"flex", alignItems:"center", gap:8 }}>
           {handle}
           <div style={{ width:12, height:12, borderRadius:"50%", background:c.dot }} />
           <span style={{ fontWeight:700, fontSize:15, color:c.text }}>{s.label}</span>
         </div>
         <button onClick={function(){ setEditShift({ idx:i, id:s.id, label:s.label, start:s.start, end:s.end, color:s.color||s.id, paidLunch:!!s.paidLunch }); }} style={{ ...GBTN, padding:"4px 12px", fontSize:12 }}>Edit</button>
       </div>
       <div style={{ fontSize:13, color:T.muted, marginBottom:4 }}>{to12(s.start)} &#8594; {to12(s.end)}</div>
       <div style={{ fontSize:11, color:T.faint }}>{hours(s)}</div>
       </>
     );
   }

   var cards = order.map(function(i, pos){
     var s = shiftDefs[i], c = shiftColor(s.id);
     if (dr && i === dr.from) return <div key={s.id} data-shift-slot={pos} aria-hidden="true" style={{ ...CARD, minHeight:dr.h, border:"2px dashed "+T.muted, background:"transparent" }} />;
     var handle = (
       <button aria-label={"Drag to reorder " + s.label} title="Drag to reorder"
         onPointerDown={function(e){ e.preventDefault(); var card = e.currentTarget.closest("[data-shift-slot]"), r = card.getBoundingClientRect(); var d = { from:i, over:i, x:e.clientX, y:e.clientY, ox:e.clientX - r.left, oy:e.clientY - r.top, w:r.width, h:r.height }; shiftDragRef.current = d; setShiftDrag(d); }}
         onKeyDown={function(e){ if (e.key === "ArrowUp" || e.key === "ArrowLeft") { e.preventDefault(); moveShiftDef(i, i - 1); } if (e.key === "ArrowDown" || e.key === "ArrowRight") { e.preventDefault(); moveShiftDef(i, i + 1); } }}
         style={{ width:32, height:36, marginLeft:-8, border:"none", background:"transparent", color:c.text, cursor:dr ? "grabbing" : "grab", touchAction:"none", fontSize:18, lineHeight:1, padding:0, display:"flex", alignItems:"center", justifyContent:"center", opacity:0.7 }}>&#10303;</button>
     );
     return <div key={s.id} data-shift-slot={pos} style={{ ...CARD, border:"2px solid "+c.border, background:c.bg, transition:"transform .15s" }}>{body(s, i, handle)}</div>;
   });
   var ghost = null;
   if (dr) { var gs = shiftDefs[dr.from], gc = shiftColor(gs.id);
     ghost = <div aria-hidden="true" style={{ ...CARD, position:"fixed", zIndex:300, pointerEvents:"none", left:dr.x - dr.ox, top:dr.y - dr.oy, width:dr.w, border:"2px solid "+gc.border, background:T.surface, boxShadow:"0 24px 48px -16px rgba(0,0,0,.55)", transform:"rotate(-1.5deg) scale(1.03)" }}><div style={{ background:gc.bg, margin:-20, padding:20 }}>{body(gs, dr.from, <span style={{ width:32, height:36, marginLeft:-8, display:"flex", alignItems:"center", justifyContent:"center", color:gc.text, fontSize:18 }}>&#10303;</span>)}</div></div>; }
   return <>{cards}{ghost}</>;
 })()}
 </div>

 <div style={{ background:T.successL, border:"1px solid var(--x6EE7B7)", borderRadius:10, padding:14, fontSize:13, color:"var(--x065F46)" }}>
 &#10003; Changes save automatically. New shifts appear in the schedule dropdown immediately.
 </div>
 </div>
 )}

 {/* SETTINGS */}
 {tab==="settings" && isAdmin && (
  <div role="tablist" aria-label="Settings sections" style={{ display:"inline-flex", gap:4, padding:4, marginBottom:16, border:"1px solid "+T.border, borderRadius:"var(--r-ctl)", background:T.surface }}>
   {[["general","General"],["layout","Schedule layout"]].map(function(o){ var on = settingsSub === o[0]; return <button key={o[0]} role="tab" aria-selected={on} onClick={function(){ setSettingsSub(o[0]); }} style={{ minHeight:36, padding:"0 14px", border:"none", borderRadius:"var(--r-ctl)", background:on?T.text:"transparent", color:on?T.bg:T.muted, fontWeight:700, fontSize:13, cursor:"pointer", fontFamily:"inherit" }}>{o[1]}</button>; })}
  </div>
 )}
 {tab==="settings" && isAdmin && settingsSub==="layout" && (
  <div style={{ ...CARD, marginBottom:16 }}>
   <div style={{ fontSize:14, fontWeight:700, color:T.text }}>Schedule layout</div>
   <div style={{ fontSize:12, color:T.muted, marginTop:2, marginBottom:14 }}>How the Schedule page looks on this device. Your team's phones don't change.</div>
   <LayoutPicker value={schedLayout} onChange={function(v){ setSchedLayout(v); showT("Schedule layout updated"); }} T={T} />
  </div>
 )}
 {tab==="settings" && settingsSub==="general" && (
  <div style={{ ...CARD, marginBottom:16, display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, flexWrap:"wrap" }}>
   <div><div style={{ fontSize:14, fontWeight:700, color:T.text }}>Appearance</div><div style={{ fontSize:12, color:T.muted, marginTop:2 }}>Dark or light. Saved on this device.</div></div>
   <div role="group" aria-label="Theme" style={{ display:"flex", border:"1px solid "+T.border, borderRadius:8, padding:2 }}>
    {[["dark","Dark"],["light","Light"]].map(function(o){ var on = theme === o[0]; return <button key={o[0]} aria-pressed={on} onClick={function(){ applyTheme(o[0]); }} style={{ minHeight:36, padding:"0 16px", borderRadius:6, border:"none", background:on?T.bg:"transparent", color:on?T.text:T.faint, fontSize:13, fontWeight:on?700:500, cursor:"pointer", fontFamily:"inherit" }}>{o[1]}</button>; })}
   </div>
  </div>
 )}
 {tab==="settings" && settingsSub==="general" && (
  <div style={{ ...CARD, marginBottom:16, display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, flexWrap:"wrap" }}>
   <div><div style={{ fontSize:14, fontWeight:700, color:T.text }}>{tr("Language")}</div><div style={{ fontSize:12, color:T.muted, marginTop:2 }}>{tr("Changes the employee screens on this phone.")}</div></div>
   <div role="group" aria-label="Language" style={{ display:"flex", border:"1px solid "+T.border, borderRadius:8, padding:2 }}>
    {[["en","English"],["es","Español"]].map(function(o){ var on = lang === o[0]; return <button key={o[0]} aria-pressed={on} onClick={function(){ changeLang(o[0]); }} style={{ minHeight:36, padding:"0 14px", border:"none", borderRadius:6, background:on?T.surface:"transparent", color:on?T.text:T.faint, fontWeight:on?700:400, fontSize:12, cursor:"pointer", fontFamily:"inherit" }}>{o[1]}</button>; })}
   </div>
  </div>
 )}
 {tab==="settings" && settingsSub==="general" && isAdmin && (
  <div style={{ ...CARD, marginBottom:16, display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, flexWrap:"wrap" }}>
   <div style={{ flex:"1 1 260px" }}><div style={{ fontSize:14, fontWeight:700, color:T.text }}>Time clock</div><div style={{ fontSize:12, color:T.muted, marginTop:2 }}>{timeClockOn ? "Employees clock in and out in ShyftRota. Turn off if your team clocks in with your payroll system." : "Off. Employees don't see Clock In, and the Time Clock page is hidden."}</div></div>
   <button role="switch" aria-checked={timeClockOn} aria-label="Time clock" onClick={function(){ var v = !timeClockOn; setTimeClockOn(v); supabase.from("properties").update({ time_clock:v }).eq("id", user.property_id).then(function(res){ if (res.error) { setTimeClockOn(!v); showT("Couldn't save. Run time-clock-and-layout.sql first.", "error"); } else showT(v ? "Time clock on" : "Time clock off"); }); }} style={{ width:52, height:32, borderRadius:999, border:"none", padding:0, position:"relative", cursor:"pointer", background:timeClockOn ? T.success : T.border, flexShrink:0 }}>
    <span style={{ position:"absolute", top:3, left:timeClockOn ? 23 : 3, width:26, height:26, borderRadius:"50%", background:"#fff", transition:"left .18s" }} />
   </button>
  </div>
 )}
 {tab==="settings" && settingsSub==="general" && isAdmin && betaProgram && (
  <div style={{ ...CARD, marginBottom:16 }}>
   <div style={{ display:"flex", alignItems:"center", gap:8 }}>
    <div style={{ fontSize:14, fontWeight:700, color:T.text }}>Beta features</div>
    <span className="mono" style={{ fontSize:10, fontWeight:600, color:T.warning, border:"1px solid "+T.warning, borderRadius:4, padding:"1px 6px" }}>EARLY ACCESS</span>
   </div>
   <div style={{ fontSize:12, color:T.muted, marginTop:3, lineHeight:1.6 }}>Try new features before everyone else. They work, but may change or have rough edges. Turning one off hides it again and keeps your data.</div>
   {BETA_FEATURES.length === 0 && (
    <div style={{ fontSize:13, color:T.faint, padding:"14px 0 2px" }}>No beta features right now. New ones show up here first.</div>
   )}
   {BETA_FEATURES.map(function(f){
    var on = !!betaFeatures[f.id];
    return (
     <div key={f.id} style={{ display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, padding:"12px 0", borderBottom:"1px solid "+T.border, flexWrap:"wrap" }}>
      <div style={{ flex:"1 1 220px", minWidth:0 }}><div style={{ fontSize:13, fontWeight:600, color:T.text }}>{f.label}</div><div style={{ fontSize:11, color:T.faint, marginTop:2 }}>{f.desc}</div></div>
      <button role="switch" aria-checked={on} aria-label={f.label + " beta"} onClick={function(){ var next = { ...betaFeatures }; if (on) delete next[f.id]; else next[f.id] = true; saveBeta({ beta_features:next }, f.label + (on ? " off" : " on")); }} style={{ width:52, height:32, borderRadius:999, border:"none", padding:0, position:"relative", cursor:"pointer", background:on ? T.success : T.border, flexShrink:0 }}>
       <span style={{ position:"absolute", top:3, left:on ? 23 : 3, width:26, height:26, borderRadius:"50%", background:"#fff", transition:"left .18s" }} />
      </button>
     </div>
    );
   })}
   {BETA_FEATURES.length > 0 && (
    <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", gap:12, padding:"12px 0 0", flexWrap:"wrap" }}>
     <div style={{ flex:"1 1 220px", minWidth:0 }}><div style={{ fontSize:13, fontWeight:600, color:T.text }}>Who sees beta features</div><div style={{ fontSize:11, color:T.faint, marginTop:2 }}>Start with managers, then open it to the whole team.</div></div>
     <div role="group" aria-label="Who sees beta features" style={{ display:"flex", border:"1px solid "+T.border, borderRadius:8, padding:2 }}>
      {[["managers","Managers"],["everyone","Everyone"]].map(function(o){ var on = betaAudience === o[0]; return <button key={o[0]} aria-pressed={on} onClick={function(){ if (!on) saveBeta({ beta_audience:o[0] }, o[0] === "everyone" ? "Beta features open to everyone" : "Beta features for managers only"); }} style={{ minHeight:36, padding:"0 14px", border:"none", borderRadius:6, background:on?T.text:"transparent", color:on?T.bg:T.muted, fontWeight:700, fontSize:13, cursor:"pointer", fontFamily:"inherit" }}>{o[1]}</button>; })}
     </div>
    </div>
   )}
  </div>
 )}
 {tab==="settings" && settingsSub==="general" && <NotificationSettings user={user} emps={emps} isAdmin={isAdmin} showT={showT} weeks={[0,1].map(function(o){ return { key:isoDate(getWeekStart(o)), label:fmtWeekRange(o) }; })} defaultWeek={weekOff === 1 ? 1 : 0} />}
 {tab==="settings" && settingsSub==="general" && (
   <Settings
     user={user}
     isAdmin={isAdmin}
     weekStartDow={weekStartDow}
     onWeekStart={saveWeekStart}
     industry={industry}
     onIndustry={function(v){ setIndustry(v); showT("Industry updated"); }}
     industries={INDUSTRIES}
     payroll={payroll}
     onPayroll={function(v){ setPayroll(v); showT("Payroll provider updated"); }}
     payrollProviders={PAYROLL_PROVIDERS}
     roomCount={roomCount}
     onRoomCount={saveRoomCount}
     thresholds={volThresholds}
     onThresholds={saveThresholds}
     onChangePassword={changeOwnPassword}
     onDeleteAccount={deleteOwnAccount}
     onLogout={logout}
   />
 )}

 {tab==="settings" && settingsSub==="general" && isAdmin && <ActivityLog user={user} />}

 {/* CHAT */}
 {tab==="chat" && <TeamChat user={user} emps={emps} />}

 {/* AI */}
 {tab==="ai" && isAdmin && (
 <div>
 <div style={{ marginBottom:14 }}>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>AI Assistant</h2>
 <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>Scheduling intelligence powered by Claude</p>
 </div>
 <div style={{ display:"grid", gridTemplateColumns:"1fr 220px", gap:14, minHeight:460 }} className="two-col">
 <AIChat emps={emps} sched={sched} user={user} volSummary={volSummary} />
 <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
 <div style={CARD}>
 <div style={{ fontSize:10, color:T.faint, fontWeight:600, letterSpacing:"0.05em", textTransform:"uppercase", marginBottom:9 }}>Quick Prompts</div>
 {["Detect all conflicts","Suggest a fair schedule","Who has the most hours?","Find coverage for nights","Who is under-scheduled?"].map(function(p,i){
 return (
 <div key={i} className="hv" style={{ padding:"6px 9px", borderRadius:7, background:T.bg, border:"1px solid "+T.border, cursor:"pointer", fontSize:12, color:T.muted, marginBottom:5 }}
 onClick={function(){
 var el = document.querySelector('input[placeholder*="Ask"]');
 if (el) {
 var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value").set;
 setter.call(el, p);
 el.dispatchEvent(new Event("input",{bubbles:true}));
 }
 }}>
 {p}
 </div>
 );
 })}
 </div>
 <div style={{ ...CARD, flex:1 }}>
 <div style={{ fontSize:10, color:T.faint, fontWeight:600, letterSpacing:"0.05em", textTransform:"uppercase", marginBottom:9 }}>Week at a Glance</div>
 {[
 {l:"Total shifts", v:DAYS.reduce(function(a,d){return a+Object.keys(weekSched[d]||{}).length;},0)}, {l:"Staff scheduled", v:new Set(DAYS.reduce(function(a,d){return a.concat(Object.keys(weekSched[d]||{}));},[])).size}, {l:"Active conflicts", v:conflicts.length, warn:conflicts.length>0}, {l:"Pending requests", v:pendingAll}, {l:"Open shifts", v:opens.filter(function(s){return s.status==="open";}).length}, ].map(function(s, i, arr){
 return (
 <div key={i} style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:7, paddingBottom:7, borderBottom:i<arr.length-1?"1px solid "+T.border:"none" }}>
 <span style={{ fontSize:12, color:T.muted }}>{s.l}</span>
 <span style={{ fontSize:14, fontWeight:700, color:s.warn?T.danger:T.text }}>{s.v}</span>
 </div>
 );
 })}
 </div>
 </div>
 </div>
 </div>
 )}

 {/* EMPLOYEE: MY SCHEDULE */}
 {tab==="myschedule" && (function(){
 var me = emps.find(function(e){return e.id===user.eid;});
 if (!me) return <div style={{ color:T.faint, padding:28, textAlign:"center" }}>{tr("No schedule found.")}</div>;
 if (!isAdmin && !isPublished) return (
   <div>
     <div style={{ marginBottom:14 }}>
       <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("My Schedule")}</h2>
       <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{weekLabel}</p>
     </div>
     <NotPosted weekLabel={weekLabel} />
   </div>
 );
 // Shift reminder
 var dayNames = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
 var todayDay = dayNames[new Date().getDay()];
 var todayShift = weekOff===0 && weekSched[todayDay] && weekSched[todayDay][me.id];
 var shiftDef = todayShift ? shiftDefs.find(function(d){ return d.id===todayShift; }) : null;
 var todayOv = todayShift ? shiftOverrides[overrideKey(weekOff, todayDay, me.id)] : null;
 var effStart = todayOv ? todayOv.start : (shiftDef ? shiftDef.start : null);
 var effEnd = todayOv ? todayOv.end : (shiftDef ? shiftDef.end : null);
 var reminderMsg = null; var reminderType = "info";
 if (todayShift && effStart) {
   var nowT = new Date();
   var sp = effStart.split(":").map(Number);
   var shiftStart = new Date(); shiftStart.setHours(sp[0], sp[1], 0, 0);
   var minsUntil = Math.round((shiftStart - nowT) / 60000);
   var lastP = timeclock.slice().reverse().find(function(p){ return p.eid===user.eid && new Date(p.ts).toDateString()===new Date().toDateString(); });
   var isClockedIn = lastP && (lastP.type==="in" || lastP.type==="lunch_in" || lastP.type==="lunch_out");
   if (isClockedIn) { reminderMsg = tr("You are clocked in. Have a great shift!"); reminderType = "success"; }
  else if (minsUntil > 0 && minsUntil <= 60) { reminderMsg = "Your " + (shiftDef?shiftDef.label:todayShift) + " shift (" + to12(effStart) + ") starts in " + minsUntil + " min. Remember to clock in!"; reminderType = "warning"; }
  else if (minsUntil > 60 && minsUntil <= 180) { reminderMsg = "Heads up — your " + (shiftDef?shiftDef.label:todayShift) + " shift starts at " + to12(effStart) + " (" + Math.round(minsUntil/60*10)/10 + " hrs away)."; reminderType = "info"; }
   else if (minsUntil <= 0 && minsUntil > -60 && !isClockedIn) { reminderMsg = "Your shift started " + Math.abs(minsUntil) + " min ago — clock in now!"; reminderType = "danger"; }
 }
 var RC = { success:{ bg:T.successL, border:"var(--x6EE7B7)", color:T.success, icon:"check" }, warning:{ bg:T.warningL, border:"var(--xFDE68A)", color:"var(--x92400E)", icon:"clock" }, danger:{ bg:T.dangerL, border:"var(--xFCA5A5)", color:T.danger, icon:"alert" }, info:{ bg:T.accentL, border:"var(--xF0A898)", color:T.accent, icon:"calendar" } };
 var rc = RC[reminderType];
 return (
 <div>
 {reminderMsg && (
   <div style={{ background:rc.bg, border:"1px solid "+rc.border, borderRadius:10, padding:"12px 14px", marginBottom:14, display:"flex", alignItems:"center", gap:10 }}>
     <Icon name={rc.icon} size={18} color={rc.color} />
     <span style={{ fontSize:13, fontWeight:600, color:rc.color }}>{reminderMsg}</span>
   </div>
 )}
 <div className="dk-only" style={{ marginBottom:14 }}>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("My Schedule")}</h2>
 <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{me.name} - {me.role}</p>
 </div>
 <div className="ph-only" style={{ marginBottom:14, padding:"0 2px" }}>
 <div style={{ fontFamily:MONO, fontSize:12, letterSpacing:"0.06em", color:T.muted }}>{new Date().toLocaleDateString(getLang()==="es"?"es":"en-US", { weekday:"short", month:"short", day:"numeric" }).toUpperCase()}</div>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:800, fontSize:30, letterSpacing:"-0.035em", marginTop:2 }}>{tr("Hi")}, {me.name.split(" ")[0]}</h2>
 </div>
 {(function(){
   if (weekOff < 0) return null;
   var now = new Date(); var days = orderedDays(); var next = null;
   for (var i = 0; i < days.length && !next; i++) {
     var d = days[i]; var sh = weekSched[d] && weekSched[d][me.id]; if (!sh) continue;
     var iso = dayToISODate(weekOff, d); if (onPtoOn(me.id, iso)) continue;
     var t = shiftTimesFor(d, me.id, sh); if (!t.start || !t.end) continue;
     var pd = iso.split("-").map(Number); var sp = t.start.split(":").map(Number);
     var startAt = new Date(pd[0], pd[1]-1, pd[2], sp[0], sp[1]||0);
     var a = hrsOf(t.start), b = hrsOf(t.end); if (b <= a) b += 24;
     var endAt = new Date(startAt.getTime() + (b - a) * 3600000);
     if (endAt > now) next = { day:d, di:i, sh:sh, t:t, startAt:startAt, s:a, en:b };
   }
   if (!next) return <div style={{ ...CARD, marginBottom:14, padding:"16px 18px" }}><div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>{tr("NEXT SHIFT")}</div><div style={{ fontSize:15, fontWeight:600, color:T.text, marginTop:6 }}>{tr("No more shifts this week")}</div></div>;
   var mins = Math.round((next.startAt - now) / 60000);
   var live = mins <= 0;
   var cd = live ? tr("ON NOW") : mins >= 1440 ? tr("IN ") + Math.floor(mins/1440) + "D " + Math.floor((mins%1440)/60) + "H" : tr("IN ") + Math.floor(mins/60) + "H " + (mins%60) + "M";
   var c = shiftColor(next.sh);
   var mates = emps.filter(function(e){
     if (e.id === me.id) return false; var sh2 = weekSched[next.day] && weekSched[next.day][e.id]; if (!sh2) return false;
     var t2 = shiftTimesFor(next.day, e.id, sh2); var x = hrsOf(t2.start), y = hrsOf(t2.end); if (x === null || y === null) return false; if (y <= x) y += 24;
     return x < next.en && y > next.s;
   });
   function big(tm){ var h = hrsOf(tm); var hh = Math.floor(h) % 24, mm = Math.round((h - Math.floor(h)) * 60); return { main:(hh % 12 || 12) + ":" + String(mm).padStart(2,"0"), ap:hh >= 12 ? "p" : "a" }; }
   var A = big(next.t.start), B = big(next.t.end);
   var dept = depts.find(function(x){ return x.id === me.dept; });
   return (
     <section aria-label="Next shift" style={{ background:T.surface, border:"1px solid "+T.border, borderRadius:"var(--r-hero)", padding:18, marginBottom:14 }}>
       <div style={{ display:"flex", justifyContent:"space-between", gap:10, fontFamily:MONO, fontSize:11 }}>
         <span style={{ color:T.muted }}>{live ? tr("ON SHIFT") : tr("NEXT SHIFT")} · {(next.day + " " + getDayDate(next.di, weekOff)).toUpperCase()}</span>
         <span style={{ color:T.accent, whiteSpace:"nowrap" }}>{cd}</span>
       </div>
       <div className="dk-only" style={{ fontFamily:MONO, fontSize:40, fontWeight:500, letterSpacing:"-0.04em", lineHeight:1, marginTop:14, color:T.text, whiteSpace:"nowrap" }}>{A.main}<span style={{ fontSize:18, color:T.faint, letterSpacing:0 }}>{A.ap}</span><span style={{ color:T.faint, padding:"0 6px" }}>–</span>{B.main}<span style={{ fontSize:18, color:T.faint, letterSpacing:0 }}>{B.ap}</span></div>
       <div className="ph-flex" style={{ alignItems:"center", gap:16, marginTop:12 }}>
       {(function(){ var R = 40, C = 2 * Math.PI * R, len = C * (Math.min(24, next.en) - next.s) / 24; return (
         <svg role="img" aria-label={next.t.label + ", " + A.main + A.ap + " to " + B.main + B.ap} width="104" height="104" viewBox="0 0 104 104" style={{ flex:"0 0 auto" }}>
           <circle cx="52" cy="52" r={R} fill="none" stroke="var(--border)" strokeWidth="13" />
           <circle cx="52" cy="52" r={R} fill="none" stroke={c.dot} strokeWidth="13" strokeLinecap="round" strokeDasharray={len.toFixed(1) + " " + C.toFixed(1)} transform={"rotate(" + (next.s * 15 - 90) + " 52 52)"} />
           <circle cx="52" cy="52" r="5" fill="var(--accent)" />
           <text x="52" y="8" textAnchor="middle" fontSize="8" fill="var(--faint)" fontFamily="IBM Plex Mono">12A</text>
           <text x="52" y="102" textAnchor="middle" fontSize="8" fill="var(--faint)" fontFamily="IBM Plex Mono">12P</text>
         </svg>
       ); })()}
       <div style={{ minWidth:0 }}>
       <div style={{ fontFamily:MONO, fontSize:26, fontWeight:500, letterSpacing:"-0.05em", lineHeight:1, marginTop:0, color:T.text, whiteSpace:"nowrap" }}>{A.main}<span style={{ fontSize:18, color:T.faint, letterSpacing:0 }}>{A.ap}</span><span style={{ color:T.faint, padding:"0 6px" }}>–</span>{B.main}<span style={{ fontSize:18, color:T.faint, letterSpacing:0 }}>{B.ap}</span></div>
       </div>
       </div>
       <div style={{ display:"flex", alignItems:"center", gap:8, marginTop:10, fontSize:13, color:T.muted, flexWrap:"wrap" }}><span style={{ width:8, height:8, background:c.dot }} /><span style={{ color:T.text, fontWeight:600 }}>{next.t.label}</span><span>{dept ? "· " + dept.name + " " : ""}· {paidHours(next.en - next.s, isPaidLunch(next.sh, shiftDefs))} hrs paid</span></div>
       <div className="dk-only" aria-hidden="true" style={{ position:"relative", height:6, marginTop:16, background:T.bg, border:"1px solid "+T.border }}>
         <div style={{ position:"absolute", left:(next.s / 24 * 100) + "%", width:((Math.min(24, next.en) - next.s) / 24 * 100) + "%", top:0, bottom:0, background:c.dot }} />
       </div>
       <div className="dk-only" aria-hidden="true" style={{ display:"flex", justifyContent:"space-between", fontFamily:MONO, fontSize:11, color:T.faint, marginTop:5 }}><span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>12a</span></div>
       {mates.length > 0 && (
         <div style={{ display:"flex", alignItems:"center", marginTop:14, paddingTop:12, borderTop:"1px solid "+T.border }}>
           {mates.slice(0,3).map(function(e, k){ return <Avatar key={e.id} emp={e} ring={true} overlap={k > 0} />; })}
           <span style={{ fontSize:12, color:T.muted, marginLeft:8 }}>On with {mates.slice(0,2).map(function(e){ return e.name.split(" ")[0]; }).join(", ")}{mates.length > 2 ? " +" + (mates.length - 2) : ""}</span>
         </div>
       )}
       {!isAdmin && (
         <div style={{ display:"grid", gridTemplateColumns:"repeat(2, minmax(0, 1fr))", gap:8, marginTop:14 }}>
           <button onClick={function(){ goTab("swap"); }} style={{ ...GBTN, color:T.text, minHeight:44, display:"flex", alignItems:"center", justifyContent:"center", gap:8 }}><Icon name="swap" size={16} />{tr("Swap")}</button>
           <button onClick={function(){ goTab("callin"); }} style={{ ...GBTN, color:T.text, minHeight:44 }}>{tr("Can't make it")}</button>
         </div>
       )}
     </section>
   );
 })()}
 <div style={{ ...CARD, padding:0, marginBottom:14, boxShadow:"none" }}>
 {orderedDays().map(function(d, di, arr){
 var shift = weekSched[d] && weekSched[d][me.id];
 var avail = me.avail.indexOf(d) >= 0;
 var dayIso = dayToISODate(weekOff, d);
 var pto = ptos.find(function(r){ return r.eid===me.id && r.status==="approved" && dayIso>=r.startDate && dayIso<=(r.endDate||r.startDate); });
 var dd = getDayDate(di, weekOff);
 var now = new Date();
 var todayIso = now.getFullYear()+"-"+String(now.getMonth()+1).padStart(2,"0")+"-"+String(now.getDate()).padStart(2,"0");
 var isToday = dayIso === todayIso;
 var body;
 if (pto) {
  body = <span style={{ display:"flex", alignItems:"center", gap:6, fontSize:13, fontWeight:600, color:"var(--x5B21B6)", whiteSpace:"nowrap" }}><Icon name="sun" size={15} />Time off</span>;
 } else if (shift) {
  var def = shiftDefs.find(function(x){ return x.id===shift; });
  var ov = shiftOverrides[overrideKey(weekOff,d,me.id)];
  var label = def ? def.label : shift.split(" ")[0];
  var hours = ov ? (to12(ov.start)+" - "+to12(ov.end)) : (def ? (to12(def.start)+" - "+to12(def.end)) : shift.split(" ").slice(1).join(" "));
  var c = shiftColor(shift);
  body = (
   <span style={{ display:"flex", alignItems:"center", gap:8, minWidth:0 }}>
    <span style={{ width:8, height:8, borderRadius:2, background:c.dot, flexShrink:0 }} />
    <span style={{ fontSize:14, fontWeight:600, color:T.text, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{label}</span>
    <span className="mono" style={{ fontSize:13, color:T.muted, whiteSpace:"nowrap", marginLeft:"auto" }}>{hours}</span>
   </span>
  );
 } else if (cellNotes[dayIso+"_"+me.id]) {
  body = <span style={{ fontSize:14, fontWeight:600, color:T.text, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", display:"block" }}>{cellNotes[dayIso+"_"+me.id]}</span>;
 } else if (!avail) {
  body = <span style={{ fontSize:13, color:T.muted }}>{tr("Off")}</span>;
 } else {
  body = <span style={{ fontSize:13, color:T.faint, whiteSpace:"nowrap" }}>{tr("Not scheduled")}</span>;
 }
 var myNote = shift && !pto ? cellNotes[dayIso+"_"+me.id] : null;
 var trackEl = null;
 if (shift && !pto) { var tt = shiftTimesFor(d, me.id, shift); var ta = hrsOf(tt.start), tb = hrsOf(tt.end); if (ta !== null && tb !== null) { if (tb <= ta) tb += 24; trackEl = <div aria-hidden="true" style={{ position:"relative", height:3, background:T.border, marginTop:7 }}><div style={{ position:"absolute", left:(ta/24*100)+"%", width:((Math.min(24, tb) - ta)/24*100)+"%", top:0, bottom:0, background:shiftColor(shift).dot }} /></div>; } }
 return (
 <div key={d} style={{ display:"flex", alignItems:"center", gap:12, padding:"12px 14px", minHeight:52, borderBottom:di<arr.length-1?"1px solid "+T.border:"none", borderLeft:"3px solid "+(isToday?T.accent:"transparent"), background:shift&&!pto?shiftColor(shift).bg:"transparent" }}>
  <div style={{ width:54, flexShrink:0 }}>
   <div style={{ fontSize:11, fontWeight:700, color:isToday?T.accent:T.faint, letterSpacing:"0.04em", textTransform:"uppercase" }}>{isToday ? tr("Today") : tr(d)}</div>
   <div className="mono" style={{ fontSize:12, color:T.text }}>{dd}</div>
  </div>
  <div style={{ flex:1, minWidth:0 }}>{body}{myNote && <div style={{ fontSize:12, color:T.muted, marginTop:3 }}>{myNote}</div>}{trackEl}</div>
 </div>
 );
 })}
 </div>
 <div style={CARD}>
 <div style={{ display:"flex", justifyContent:"space-between", marginBottom:9 }}>
 <span style={{ fontSize:13, color:T.muted }}>{tr("Hours this week")}</span>
 <span className="mono" style={{ fontSize:13, fontWeight:600, color:T.success, whiteSpace:"nowrap" }}>{weekHours(me.id, weekSched, shiftDefs)}h / {me.max}h</span>
 </div>
 <div style={{ height:5, background:T.bg, borderRadius:4, border:"1px solid "+T.border }}>
 <div style={{ height:"100%", width:Math.min(100,weekHours(me.id, weekSched, shiftDefs)/me.max*100)+"%", borderRadius:4, background:T.accent, transition:"width .4s" }} />
 </div>
 </div>
 <CalendarSync />
 </div>
 );
 })()}


            {/* WHO'S WORKING TODAY */}
            {tab==="today" && !isAdmin && (function(){
              var myEmp  = emps.find(function(e){ return e.id===user.eid; });
              var myDept = myEmp && depts.find(function(d){ return d.id===myEmp.dept; });
              var visibleIds   = myDept ? [myDept.id].concat(myDept.linked||[]) : [];
              var visibleDepts = depts.filter(function(d){ return visibleIds.indexOf(d.id)>=0; });
              var dayNames = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
              var todayDay = dayNames[new Date().getDay()];
              if (!isPublished) return (
                <div>
                  <div style={{ marginBottom:18 }}>
                    <div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>{new Date().toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"}).toUpperCase()}</div>
                    <div style={{ fontFamily:MONO, fontSize:56, fontWeight:500, letterSpacing:"-0.06em", lineHeight:1, color:T.text, margin:"10px 0 14px" }}>{(function(){ var n = new Date(); var h = n.getHours(); return (h % 12 || 12) + ":" + String(n.getMinutes()).padStart(2,"0"); })()}<span style={{ fontSize:18, letterSpacing:0, color:T.faint, marginLeft:6 }}>{new Date().getHours() >= 12 ? "PM" : "AM"}</span></div>
                    <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("Who's working today")}</h2>
                  </div>
                  <NotPosted weekLabel={weekLabel} />
                </div>
              );
              return (
                <div>
                  <div style={{ marginBottom:18 }}>
                    <div style={{ fontFamily:MONO, fontSize:11, color:T.faint }}>{new Date().toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"}).toUpperCase()}</div>
                    <div style={{ fontFamily:MONO, fontSize:56, fontWeight:500, letterSpacing:"-0.06em", lineHeight:1, color:T.text, margin:"10px 0 14px" }}>{(function(){ var n = new Date(); var h = n.getHours(); return (h % 12 || 12) + ":" + String(n.getMinutes()).padStart(2,"0"); })()}<span style={{ fontSize:18, letterSpacing:0, color:T.faint, marginLeft:6 }}>{new Date().getHours() >= 12 ? "PM" : "AM"}</span></div>
                    <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("Who's working today")}</h2>
                    <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{todayDay} — your department{visibleDepts.length>1?" and linked teams":""}</p>
                  </div>
                  {visibleDepts.length===0 && (
                    <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:32 }}>{tr("You haven't been assigned to a department yet. Ask your admin to set this up in the Departments tab.")}</div>
                  )}
                  {visibleDepts.map(function(dept){
                    var deptEmps     = emps.filter(function(e){ return e.dept===dept.id; });
                    var workingToday = deptEmps.filter(function(e){ return weekSched[todayDay] && weekSched[todayDay][e.id]; });
                    var isMyDept     = myDept && dept.id===myDept.id;
                    return (
                      <div key={dept.id} style={{ marginBottom:24 }}>
                        <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:12 }}>
                          <div style={{ width:10, height:10, borderRadius:"50%", background:dept.color }} />
                          <span style={{ fontWeight:700, fontSize:14 }}>{dept.name}</span>
                          {isMyDept && <span style={{ padding:"2px 8px", borderRadius:20, background:dept.color+"22", color:deptInk(dept.color), fontSize:11, fontWeight:600 }}>{tr("Your team")}</span>}
                          <span style={{ fontSize:12, color:T.faint }}>{workingToday.length} on shift</span>
                        </div>
                        {workingToday.length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:18 }}>Nobody from {dept.name} is scheduled today</div>}
                        <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(155px,1fr))", gap:8 }}>
                          {workingToday.map(function(e){
                            var shift = weekSched[todayDay][e.id];
                            var sc    = shiftColor(shift);
                            var isMe  = e.id===user.eid;
                            return (
                              <div key={e.id} style={{ ...CARD, padding:14, border:"1px solid "+(isMe?dept.color:T.border), background:isMe?(dept.color+"0D"):T.surface }}>
                                <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:8 }}>
                                  <div style={{ width:30, height:30, borderRadius:"50%", background:colorFor(e.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:700, color:"white", flexShrink:0 }}>{initials(e.name)}</div>
                                  <div style={{ minWidth:0 }}>
                                    <div style={{ fontSize:12, fontWeight:600, color:T.text, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{e.name.split(" ")[0]}{isMe?" (You)":""}</div>
                                    <div style={{ fontSize:11, color:T.faint, overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{e.role}</div>
                                  </div>
                                </div>
                                {sc && <span style={{ padding:"3px 9px", borderRadius:20, background:sc.bg, color:sc.text, border:"1px solid "+sc.border, fontSize:11, fontWeight:600 }}>{(function(){ var def=shiftDefs.find(function(d){return d.id===shift;}); var ov=shiftOverrides[overrideKey(0,todayDay,e.id)]; if(ov) return def?(def.label+" "+to12(ov.start)+"-"+to12(ov.end)):(to12(ov.start)+"-"+to12(ov.end)); return def?(def.label+" "+to12(def.start)+"-"+to12(def.end)):shift; })()}</span>}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}

 {/* EMPLOYEE: OPEN SHIFTS */}
 {tab==="openShifts" && !isAdmin && (
 <div>
 <div style={{ fontSize:13, color:T.muted, marginBottom:16 }}>{tr("Pick up available shifts posted by your manager")}</div>
 {opens.filter(function(s){return s.status==="open";}).length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:32 }}>{tr("No open shifts available right now")}</div>}
 <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(240px,1fr))", gap:12 }}>
 {opens.filter(function(s){return s.status==="open";}).map(function(s){
 return (
 <div key={s.id} style={{ ...CARD, border:"2px solid "+T.accentL }}>
 <div style={{ display:"flex", gap:6, marginBottom:9, flexWrap:"wrap" }}>
 <span style={{ padding:"3px 9px", borderRadius:20, background:T.accentL, color:T.accent, fontSize:12, fontWeight:600 }}>{openDateLabel(s)}</span>
 <span style={{ padding:"3px 9px", borderRadius:20, background:shiftColor(s.shift).bg, color:shiftColor(s.shift).text, fontSize:12, fontWeight:600 }}>{s.shift}</span>
 </div>
 {s.role && <div style={{ fontSize:12, color:T.muted, marginBottom:5 }}>Role: {s.role}</div>}
 {s.note && <div style={{ fontSize:12, color:T.faint, marginBottom:9 }}>{s.note}</div>}
 <div style={{ fontSize:11, color:T.faint, marginBottom:11 }}>Posted by {s.postedBy}</div>
 <button onClick={function(){claimShift(s.id);}} style={{ ...BTN, width:"100%", fontSize:13 }}>{tr("Claim this shift")}</button>
 </div>
 );
 })}
 </div>
 {opens.filter(function(s){return s.claimedBy===user.eid;}).length > 0 && (
 <div style={{ marginTop:24 }}>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:10 }}>{tr("My Claimed Shifts")}</div>
 <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
 {opens.filter(function(s){return s.claimedBy===user.eid;}).map(function(s){
 return (
 <div key={s.id} style={CARD}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:8 }}>
 <div style={{ display:"flex", gap:6 }}>
 <span style={{ padding:"2px 8px", borderRadius:20, background:T.accentL, color:T.accent, fontSize:11 }}>{openDateLabel(s)}</span>
 <span style={{ padding:"2px 8px", borderRadius:20, background:shiftColor(s.shift).bg, color:shiftColor(s.shift).text, fontSize:11 }}>{s.shift}</span>
 </div>
 <Badge status={s.status==="filled"?"approved":"pending"} />
 </div>
 </div>
 );
 })}
 </div>
 </div>
 )}
 </div>
 )}

 {/* EMPLOYEE: TIME OFF */}
 {tab==="myrequests" && !isAdmin && (
  <div role="tablist" aria-label={tr("Requests")} style={{ display:"grid", gridTemplateColumns:"repeat(3, minmax(0, 1fr))", gap:4, padding:3, border:"1px solid "+T.border, borderRadius:10, marginBottom:16, background:T.bg }}>
   {[["timeoff",tr("Time off")],["swap",tr("Swap")],["callin",tr("Call in")]].map(function(o){ var on = reqSub===o[0]; return (
    <button key={o[0]} role="tab" aria-selected={on} onClick={function(){ setReqSub(o[0]); }} style={{ minHeight:44, border:"none", borderRadius:8, background:on?T.surface:"transparent", color:on?T.text:T.muted, fontWeight:on?700:500, fontSize:14, cursor:"pointer", fontFamily:"inherit", boxShadow:on?"var(--shadow)":"none" }}>{o[1]}</button>
   ); })}
  </div>
 )}
 {tab==="myrequests" && reqSub==="timeoff" && !isAdmin && (
 <div>
 <div style={{ marginBottom:14 }}>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("Time Off")}</h2>
 <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{tr("Request vacation, sick days, or personal time")}</p>
 </div>
 <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:16, maxWidth:640 }} className="two-col">
 <div style={CARD}>
 <div style={{ fontWeight:700, fontSize:15, marginBottom:14 }}>{tr("New Request")}</div>
 <div style={{ marginBottom:11 }}><label style={LBL}>{tr("Request type")}</label><select value={ptoType} onChange={function(e){setPtoType(e.target.value);}} style={INP}>{PTO_TYPES.map(function(pt){return <option key={pt} value={pt}>{tr(pt)}</option>;})}</select></div>
 <div style={{ marginBottom:11, position:"relative" }}><DateInput label={tr("Start date")} value={ptoDate} onChange={setPtoDate} rangeEnd={ptoEnd} onRangeEnd={setPtoEnd} allowRange placeholder={tr("Select start date")} /></div>
 {ptoDate && <div style={{ marginBottom:11, position:"relative" }}><DateInput label={tr("End date (optional)")} value={ptoEnd} onChange={setPtoEnd} placeholder={tr("Same as start")} /></div>}
 <div style={{ marginBottom:14 }}><label style={LBL}>{tr("Note for manager")}</label><input value={ptoNote} onChange={function(e){setPtoNote(e.target.value);}} placeholder={tr("Any details...")} style={INP} /></div>
 <button onClick={submitPTO} style={{ ...BTN, width:"100%", padding:"10px" }}>{tr("Submit Request")}</button>
 </div>
 <div>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:11 }}>{tr("Your Requests")}</div>
 {ptos.filter(function(r){return r.eid===user.eid;}).length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13 }}>{tr("No requests yet")}</div>}
 <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
 {ptos.filter(function(r){return r.eid===user.eid;}).map(function(req){
 return (
 <div key={req.id} style={CARD}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:3 }}>
 <span style={{ fontSize:12, fontWeight:600 }}>{req.type}</span>
 <Badge status={req.status} />
 </div>
 <div style={{ fontSize:12, color:T.muted }}>{req.startDate}{req.endDate&&req.endDate!==req.startDate?" to "+req.endDate:""}</div>
 {req.note && <div style={{ fontSize:11, color:T.faint, marginTop:3 }}>{req.note}</div>}
 </div>
 );
 })}
 </div>
 </div>
 </div>
 </div>
 )}

 {/* EMPLOYEE: SWAP */}
 {tab==="myrequests" && reqSub==="swap" && !isAdmin && (
 <div>
 <div style={{ marginBottom:14 }}>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("Shift Swap")}</h2>
 <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{tr("Request a swap with a colleague")}</p>
 </div>
 {!isPublished && <div style={{ marginBottom:16 }}><NotPosted weekLabel={weekLabel} compact /></div>}
 {isPublished && (
 <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:16, maxWidth:640 }} className="two-col">
 <div style={CARD}>
 <div style={{ fontWeight:700, fontSize:15, marginBottom:14 }}>{tr("New Request")}</div>

 {(function(){
   var myShift = weekSched[swapForm.day] && weekSched[swapForm.day][user.eid];
   var sc = myShift ? shiftColor(myShift) : null;
   return (
     <div style={{ marginBottom:14 }}>
       <label style={LBL}>Your shift on {swapForm.day}</label>
       {myShift && sc
         ? <div style={{ display:"flex", alignItems:"center", gap:10, padding:"10px 12px", borderRadius:9, background:sc.bg, border:"1px solid "+sc.border }}>
             <Icon name="calendar" size={14} />
             <div><div style={{ fontSize:13, fontWeight:700, color:sc.text }}>{(function(){ var _sd=shiftDefs.find(function(d){return d.id===myShift;}); return _sd?(_sd.label+" "+to12(_sd.start)+"-"+to12(_sd.end)):myShift; })()}</div><div style={{ fontSize:11, color:sc.text, opacity:0.8 }}>{tr("Your current shift — this is what you're swapping")}</div></div>
           </div>
         : <div style={{ padding:"10px 12px", borderRadius:9, background:T.bg, border:"1px solid "+T.border, fontSize:13, color:T.faint }}>You have no shift on {swapForm.day}</div>
       }
     </div>
   );
 })()}

 <div style={{ marginBottom:11 }}><label style={LBL}>{tr("Swap with")}</label><select value={swapForm.toId} onChange={function(e){setSwapForm(function(p){return {...p,toId:e.target.value};});}} style={INP}><option value="">{tr("Select a colleague...")}</option>{emps.filter(function(e){return e.id!==user.eid;}).map(function(e){return <option key={e.id} value={e.id}>{e.name} — {e.role}</option>; })}</select></div>

 <div style={{ marginBottom:11 }}><label style={LBL}>{tr("Day")}</label><select value={swapForm.day} onChange={function(e){setSwapForm(function(p){return {...p,day:e.target.value};});}} style={INP}>{orderedDays().map(function(d){return <option key={d}>{d}</option>;})}</select></div>

 {swapForm.toId ? (function(){
   var toEmp      = emps.find(function(e){ return e.id===Number(swapForm.toId); });
   var theirShift = weekSched[swapForm.day] && weekSched[swapForm.day][Number(swapForm.toId)];
   var sc2 = theirShift ? shiftColor(theirShift) : null;
   return (
     <div style={{ marginBottom:14 }}>
       <label style={LBL}>{toEmp ? toEmp.name.split(" ")[0] : tr("Their")} {tr("shift on")} {tr(swapForm.day)}</label>
       {theirShift && sc2
         ? <div style={{ display:"flex", alignItems:"center", gap:10, padding:"10px 12px", borderRadius:9, background:sc2.bg, border:"1px solid "+sc2.border }}>
             <Icon name="swap" size={14} />
             <div><div style={{ fontSize:13, fontWeight:700, color:sc2.text }}>{(function(){ var _sd=shiftDefs.find(function(d){return d.id===theirShift;}); return _sd?(_sd.label+" "+to12(_sd.start)+"-"+to12(_sd.end)):theirShift; })()}</div><div style={{ fontSize:11, color:sc2.text, opacity:0.8 }}>{tr("You would take this shift")}</div></div>
           </div>
         : <div style={{ padding:"10px 12px", borderRadius:9, background:T.bg, border:"1px solid "+T.border, fontSize:13, color:T.faint }}>{toEmp ? toEmp.name.split(" ")[0] : tr("They")} {tr("has no shift on")} {tr(swapForm.day)}</div>
       }
     </div>
   );
 })() : null}

 <div style={{ marginBottom:14 }}><label style={LBL}>{tr("Reason (optional)")}</label><input value={swapForm.reason} onChange={function(e){setSwapForm(function(p){return {...p,reason:e.target.value};});}} placeholder="e.g. Family event" style={INP} /></div>
 <button onClick={submitSwap} style={{ ...BTN, width:"100%", padding:"10px" }}>{tr("Submit Request")}</button>
 </div>
 <div>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:11 }}>{tr("Your Requests")}</div>
 {swaps.filter(function(r){return r.fromId===user.eid;}).length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13 }}>{tr("No requests yet")}</div>}
 <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
 {swaps.filter(function(r){return r.fromId===user.eid;}).map(function(req){
 return (
 <div key={req.id} style={CARD}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:3 }}>
 <span style={{ fontSize:12, fontWeight:600 }}>{req.day} - {(function(){ var _sd=shiftDefs.find(function(d){return d.id===req.shift;}); return _sd?(_sd.label+" "+to12(_sd.start)+"-"+to12(_sd.end)):req.shift; })()}</span>
 <Badge status={req.status} />
 </div>
 <div style={{ fontSize:12, color:T.muted }}>To: {empName(req.toId, req.to)}</div>
 </div>
 );
 })}
 </div>
 </div>
 </div>
 )}
 </div>
 )}

 {/* EMPLOYEE: CALL IN */}
 {tab==="myrequests" && reqSub==="callin" && !isAdmin && (
 <div style={{ maxWidth:420 }}>
 <div style={{ marginBottom:14 }}>
 <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("Call In")}</h2>
 <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{tr("Notify your manager if you will be absent, late, or leaving early.")}</p>
 </div>
 <div style={CARD}>
 <div style={{ fontWeight:700, fontSize:15, marginBottom:14 }}>{tr("Attendance Notice")}</div>
 <div style={{ marginBottom:11 }}>
 <label style={LBL}>{tr("Type")}</label>
 <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:7 }}>
 {ATTEND.map(function(t){
 return (
 <button key={t} onClick={function(){setCallType(t);}} style={{ padding:"9px 12px", borderRadius:9, border:"2px solid "+(callType===t?T.accent:T.border), background:callType===t?T.accentL:T.surface, color:callType===t?T.accent:T.muted, cursor:"pointer", fontSize:12, fontWeight:callType===t?600:400, fontFamily:"inherit" }}>{tr(t)}</button>
 );
 })}
 </div>
 </div>
 <div style={{ marginBottom:16 }}>
 <label style={LBL}>{tr("Note")}</label>
 <textarea value={callNote} onChange={function(e){setCallNote(e.target.value);}} placeholder={tr("Let your manager know what's happening...")} rows={3} style={{ ...INP, resize:"vertical" }} />
 </div>
 <button onClick={submitCallin} style={{ ...BTN, width:"100%", background:T.danger, padding:"10px" }}>{tr("Send Notice")}</button>
 </div>
 {callins.filter(function(c){return c.eid===user.eid;}).length > 0 && (
 <div style={{ marginTop:20 }}>
 <div style={{ fontSize:13, fontWeight:600, marginBottom:10 }}>{tr("Your Recent Notices")}</div>
 <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
 {callins.filter(function(c){return c.eid===user.eid;}).map(function(c){
 return (
 <div key={c.id} style={CARD}>
 <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center" }}>
 <span style={{ padding:"2px 8px", borderRadius:20, background:T.dangerL, color:T.danger, fontSize:11, fontWeight:600 }}>{c.type}</span>
 <span style={{ fontSize:11, color:c.status==="acknowledged"?T.success:T.faint }}>{c.status==="acknowledged"?tr("Acknowledged"):tr("Pending")}</span>
 </div>
 {c.note && <div style={{ fontSize:12, color:T.muted, marginTop:6 }}>{c.note}</div>}
 <div style={{ fontSize:11, color:T.faint, marginTop:4 }}>{fmtAgo(c.ts)}</div>
 </div>
 );
 })}
 </div>
 </div>
 )}
 </div>
 )}

            {/* EMPLOYEE: CLOCK IN */}
            {tab==="clockin" && !isAdmin && timeClockOn && (function(){
              var myEmp = emps.find(function(e){ return e.id===user.eid; });
              var dayNames = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
              var todayDay = dayNames[new Date().getDay()];
              var todayShift = weekSched[todayDay] && weekSched[todayDay][user.eid] ? weekSched[todayDay][user.eid] : null;
              var lastPunch = timeclock.slice().reverse().find(function(p){ return p.eid===user.eid; });
              // On the clock = last punch is "in" or "lunch_in". On break = "lunch_out" (still on shift, not working).
              var onBreak = !!lastPunch && lastPunch.type==="lunch_out";
              var isClockedIn = !!lastPunch && (lastPunch.type==="in" || lastPunch.type==="lunch_in");
              var onShift = isClockedIn || onBreak;
              var shiftStartPunch = null;
              if (onShift) { for (var spi = timeclock.length-1; spi >= 0; spi--) { var spp = timeclock[spi]; if (spp.eid!==user.eid) continue; if (spp.type==="out") break; if (spp.type==="in") { shiftStartPunch = spp; break; } } }
              var todayPunches = timeclock.filter(function(p){ return p.eid===user.eid && new Date(p.ts).toDateString()===new Date().toDateString(); });
              async function clockIn()  { var realId = await syncPunchInsert(user.eid, "in", Date.now(), false); setTimeclock(function(p){ return p.concat([{id:realId||Date.now(),eid:user.eid,ename:(myEmp&&myEmp.name)||user.name,type:"in",ts:Date.now(),shift:todayShift||""}]); }); showT(tr("Clocked in! Have a great shift.")); }
              async function clockOut() { var realId = await syncPunchInsert(user.eid, "out", Date.now(), false); setTimeclock(function(p){ return p.concat([{id:realId||Date.now(),eid:user.eid,ename:(myEmp&&myEmp.name)||user.name,type:"out",ts:Date.now(),shift:todayShift||""}]); }); showT(tr("Clocked out! See you next time.")); }
              var now = new Date();
              var hr = now.getHours(); var mn = String(now.getMinutes()).padStart(2,"0"); var ap = hr>=12?"PM":"AM"; hr=hr%12||12;
              var sc = todayShift ? shiftColor(todayShift) : null;
              return (
                <div style={{ maxWidth:400 }}>
                  <div style={{ marginBottom:16 }}>
                    <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>{tr("Clock In / Out")}</h2>
                    <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>{tr("Track your hours for payroll")}</p>
                  </div>
                  <div style={{ ...CARD, textAlign:"center", padding:28, marginBottom:16 }}>
                    {todayShift && sc ? (
                      <div style={{ marginBottom:14 }}>
                        <div style={{ fontSize:11, color:T.faint, fontWeight:600, textTransform:"uppercase", letterSpacing:"0.05em", marginBottom:6 }}>{tr("Today's Shift")}</div>
                        <span style={{ padding:"5px 14px", borderRadius:20, background:sc.bg, color:sc.text, fontSize:13, fontWeight:600, border:"1px solid "+sc.border }}>{todayShift}</span>
                      </div>
                    ) : <div style={{ marginBottom:14, fontSize:13, color:T.faint }}>{tr("No shift scheduled today")}</div>}
                    <div style={{ fontFamily:MONO, fontSize:60, fontWeight:500, letterSpacing:"-0.06em", lineHeight:1, color:T.text, marginBottom:8 }}>{hr}:{mn}<span style={{ fontSize:18, letterSpacing:0, color:T.faint, marginLeft:6 }}>{ap}</span></div>
                    <div style={{ fontSize:12, color:T.faint, marginBottom:18 }}>{now.toLocaleDateString("en-US",{weekday:"long",month:"long",day:"numeric"})}</div>
                    {isClockedIn && lastPunch && (function(){
                      var since = new Date((shiftStartPunch||lastPunch).ts).getTime(); var worked = Math.max(0, Math.round((Date.now() - since) / 60000));
                      var tt = todayShift ? shiftTimesFor(todayDay, user.eid, todayShift) : null;
                      var ta = tt ? hrsOf(tt.start) : null, tb = tt ? hrsOf(tt.end) : null; if (ta !== null && tb !== null && tb <= ta) tb += 24;
                      var total = (ta !== null && tb !== null) ? (tb - ta) * 60 : 480;
                      return (
                        <div style={{ textAlign:"left", marginBottom:18 }}>
                          <div aria-hidden="true" style={{ position:"relative", height:8, background:T.bg, border:"1px solid "+T.border }}><div style={{ position:"absolute", left:0, top:0, bottom:0, width:Math.min(100, worked/total*100)+"%", background:T.text }} /></div>
                          <div style={{ display:"flex", justifyContent:"space-between", fontFamily:MONO, fontSize:11, color:T.faint, marginTop:6 }}><span>{Math.floor(worked/60)}H {worked%60}M WORKED</span>{tt && tt.end ? <span>ENDS {shortT(tt.end).toUpperCase()}</span> : null}</div>
                        </div>
                      );
                    })()}
                    <div style={{ display:"inline-flex", alignItems:"center", gap:6, padding:"5px 12px", borderRadius:20, background:isClockedIn?T.successL:onBreak?"var(--xFEF9C3)":T.bg, border:"1px solid "+(isClockedIn?"var(--x6EE7B7)":onBreak?"var(--xFDE047)":T.border), marginBottom:18 }}>
                      <div style={{ width:8, height:8, borderRadius:"50%", background:isClockedIn?T.success:onBreak?"var(--x854D0E)":T.faint, animation:isClockedIn?"pulse 2s infinite":"none" }} />
                      <span style={{ fontSize:12, fontWeight:600, color:isClockedIn?T.success:onBreak?"var(--x854D0E)":T.faint }}>{isClockedIn?tr("Clocked In"):onBreak?tr("On Lunch"):tr("Not Clocked In")}</span>
                    </div>
                    {onBreak
                      ? <button onClick={async function(){ var realId = await syncPunchInsert(user.eid, "lunch_in", Date.now(), false); setTimeclock(function(p){ return p.concat([{id:realId||Date.now(),eid:user.eid,ename:(myEmp&&myEmp.name)||user.name,type:"lunch_in",ts:Date.now(),shift:todayShift||""}]); }); showT(tr("Back from lunch!")); }}
                          style={{ ...BTN, width:"100%", padding:"14px", fontSize:15, fontWeight:700, background:"var(--btnLunchIn)", color:"var(--btnOn)", borderRadius:12 }}>{tr("Back From Lunch")}</button>
                      : !isClockedIn
                      ? <button onClick={clockIn}  style={{ ...BTN, width:"100%", padding:"14px", fontSize:15, fontWeight:700, background:"var(--btnIn)", color:"var(--btnOn)", borderRadius:12, display:"flex", alignItems:"center", justifyContent:"center", gap:8 }}><Icon name="login" size={17} />{tr("Clock In")}</button>
                      : (
                        <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
                          <button onClick={clockOut} style={{ ...BTN, width:"100%", padding:"13px", fontSize:15, fontWeight:700, background:"var(--btnOut)", color:"var(--btnOn)", borderRadius:12, display:"flex", alignItems:"center", justifyContent:"center", gap:8 }}><Icon name="logout" size={17} />{tr("Clock Out")}</button>
                          <div style={{ display:"grid", gridTemplateColumns:"1fr", gap:9 }}>
                            <button onClick={async function(){ var realId = await syncPunchInsert(user.eid, "lunch_out", Date.now(), false); setTimeclock(function(p){ return p.concat([{id:realId||Date.now(),eid:user.eid,ename:(myEmp&&myEmp.name)||user.name,type:"lunch_out",ts:Date.now(),shift:todayShift||""}]); }); showT(tr("Lunch started - enjoy your break!")); }}
                              style={{ ...BTN, padding:"10px", fontSize:13, fontWeight:600, background:"var(--btnLunchOut)", color:"var(--btnOn)", borderRadius:10 }}>{tr("Lunch Out")}</button>
                          </div>
                        </div>
                      )}
                  </div>
                  {todayPunches.length > 0 && (
                    <div style={CARD}>
                      <div style={{ fontSize:12, fontWeight:700, color:T.text, marginBottom:10 }}>{tr("Today's punches")}</div>
                      <div style={{ display:"flex", flexDirection:"column", gap:7 }}>
                        {todayPunches.map(function(p){
                          var t   = new Date(p.ts);
                          var st  = getPunchStatus(p, shiftDefs);
                          return (
                            <div key={p.id} style={{ display:"flex", justifyContent:"space-between", alignItems:"center", padding:"7px 10px", borderRadius:8, background:st.bg, border:"1px solid "+st.border }}>
                              <span style={{ fontSize:12, fontWeight:700, color:st.color }}>{st.label}</span>
                              <span style={{ fontSize:13, fontWeight:700, color:T.text }}>{t.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ADMIN: TIME CLOCK */}
            {tab==="timeclock" && isAdmin && timeClockOn && (function(){
              var clockedInNow = emps.filter(function(e){
                var last = timeclock.slice().reverse().find(function(p){ return p.eid===e.id; });
                return last && (last.type==="in" || last.type==="lunch_in" || last.type==="lunch_out");
              }).map(function(e){
                var mine = timeclock.filter(function(p){ return p.eid===e.id; });
                var last = mine[mine.length-1];
                var start = last;
                for (var k = mine.length-1; k >= 0; k--) { if (mine[k].type==="out") break; if (mine[k].type==="in") { start = mine[k]; break; } }
                return {emp:e, since:start.ts, onBreak:last.type==="lunch_out"};
              });
              var summary = {};
              timeclock.forEach(function(p){
                if (!summary[p.eid]) summary[p.eid] = {ename:p.ename, eid:p.eid, records:[]};
                summary[p.eid].records.push(p);
              });
              function exportPaychex() {
                var provLabel = (PAYROLL_PROVIDERS.find(function(p){return p.id===payroll;})||{label:"Payroll"}).label;
                var rows = [["Employee","Date","Clock In","Lunch Out","Lunch In","Clock Out","Hours Worked (excl. lunch)","Shift"].join(",")];
                var grouped = {};
                timeclock.forEach(function(p){
                  var ds = new Date(p.ts).toLocaleDateString();
                  var k  = p.eid+"_"+ds;
                  if (!grouped[k]) grouped[k] = {ename:p.ename,date:ds,shift:p.shift,ins:[],outs:[],lunchOuts:[],lunchIns:[]};
                  if (p.type==="in")        grouped[k].ins.push(p.ts);
                  if (p.type==="out")       grouped[k].outs.push(p.ts);
                  if (p.type==="lunch_out") grouped[k].lunchOuts.push(p.ts);
                  if (p.type==="lunch_in")  grouped[k].lunchIns.push(p.ts);
                });
                Object.keys(grouped).forEach(function(k){
                  var g     = grouped[k];
                  var inT   = g.ins.length      ? new Date(g.ins[0]).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}) : "";
                  var loutT = g.lunchOuts.length ? new Date(g.lunchOuts[0]).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}) : "";
                  var linT  = g.lunchIns.length  ? new Date(g.lunchIns[0]).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}) : "";
                  var outT  = g.outs.length      ? new Date(g.outs[g.outs.length-1]).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}) : "";
                  var totalMs = g.ins.length && g.outs.length ? g.outs[g.outs.length-1]-g.ins[0] : 0;
                  var lunchMs = g.lunchOuts.length && g.lunchIns.length ? g.lunchIns[0]-g.lunchOuts[0] : 0;
                  var hrs   = totalMs > 0 ? ((totalMs-lunchMs)/3600000).toFixed(2) : "";
                  rows.push([g.ename,g.date,inT,loutT,linT,outT,hrs,g.shift].join(","));
                });
                var a = document.createElement("a");
                a.href = URL.createObjectURL(new Blob([rows.join("\n")],{type:"text/csv"}));
                a.download = "ShyftRota_Paychex.csv";
                a.click();
              }
              async function addOverridePunch() {
                if (!overrideEid || !overrideTime) { showT("Select employee and time","error"); return; }
                var emp = emps.find(function(e){ return e.id===overrideEid; });
                var dtStr = overrideDate + "T" + overrideTime + ":00";
                var ts = new Date(dtStr).getTime();
                if (isNaN(ts)) { showT("Invalid date or time","error"); return; }
                var realId = await syncPunchInsert(overrideEid, overrideType, ts, true);
                setTimeclock(function(p){ return p.concat([{id:realId||Date.now(),eid:overrideEid,ename:emp?emp.name:"",type:overrideType,ts:ts,shift:"",overrideBy:user.name}]); });
                setOverrideEid(null);
  var rn=new Date(); setOverrideTime(String(rn.getHours()).padStart(2,"0")+":"+String(rn.getMinutes()).padStart(2,"0"));
  setOverrideDate(new Date().toISOString().slice(0,10));
                showT("Punch added for "+(emp?emp.name:"employee"),"info");
                writeAudit("PUNCH_ADDED", (emp?emp.name:"employee")+" · "+overrideType+" · "+new Date(ts).toLocaleString(), user.id);
              }

              async function forceClockOut(eid, ename) {
                var now = new Date();
                var realId = await syncPunchInsert(eid, "out", now.getTime(), true);
                setTimeclock(function(p){ return p.concat([{id:realId||Date.now(),eid:eid,ename:ename,type:"out",ts:now.getTime(),shift:"",overrideBy:user.name}]); });
                showT(ename+" clocked out by admin","info");
                writeAudit("FORCE_CLOCK_OUT", ename+" · "+now.toLocaleString(), user.id);
              }

              function deletePunch(id) {
                var gone = timeclock.find(function(x){ return x.id===id; });
                writeAudit("PUNCH_DELETED", gone ? (gone.ename+" · "+gone.type+" · "+new Date(gone.ts).toLocaleString()) : "punch "+id, user.id);
                setTimeclock(function(p){ return p.filter(function(x){ return x.id!==id; }); });
                showT("Punch deleted","info");
                supabase.from("timeclock_punches").delete().eq("id", id).then(function(res){
                 if (res.error) console.error("punch delete sync failed:", res.error);
                });
              }

              function saveEditPunch(id) {
                if (!editPunchTime) { showT("Enter a time","error"); return; }
                var dtStr = editPunchDate + "T" + editPunchTime + ":00";
                var ts = new Date(dtStr).getTime();
                if (isNaN(ts)) { showT("Invalid time","error"); return; }
                var was = timeclock.find(function(x){ return x.id===id; });
                writeAudit("PUNCH_EDITED", was ? (was.ename+" · "+was.type+" · "+new Date(was.ts).toLocaleString()+" \u2192 "+new Date(ts).toLocaleString()) : "punch "+id, user.id);
                setTimeclock(function(p){ return p.map(function(x){ return x.id===id ? {...x, ts:ts, editedBy:user.name} : x; }); });
                setEditingPunchId(null);
                showT("Punch updated","info");
                supabase.from("timeclock_punches").update({ punched_at: new Date(ts).toISOString(), is_override: true, overridden_by: user.id }).eq("id", id).then(function(res){
                 if (res.error) console.error("punch edit sync failed:", res.error);
                });
              }

              var providerLabel = (PAYROLL_PROVIDERS.find(function(p){return p.id===payroll;})||{label:"Payroll"}).label;

              return (
                <div>
                  {/* Header */}
                  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20, flexWrap:"wrap", gap:12 }}>
                    <div>
                      <h2 style={{ fontFamily:"var(--font-ui)", fontWeight:700, fontSize:18 }}>Time Clock</h2>
                      <p style={{ color:T.muted, fontSize:12, marginTop:3 }}>Live attendance + payroll-ready export</p>
                    </div>
                    <button onClick={exportPaychex} style={{ ...BTN, fontSize:13, display:"flex", alignItems:"center", gap:7, background:"linear-gradient(135deg,#0F766E,#0D9488)" }}>
                      <Icon name="file" size={15} />Export for {providerLabel}
                    </button>
                  </div>

                  {/* Admin Override Panel */}
                  <div style={{ background:T.surface, border:"2px solid var(--xA5B4FC)", borderRadius:12, padding:16, marginBottom:22, boxSizing:"border-box" }}>
                    <div style={{ fontSize:13, fontWeight:700, color:T.text, marginBottom:14 }}>&#9998; Admin Override — Add or Fix a Punch</div>
                    <div style={{ display:"flex", flexDirection:"column", gap:10, marginBottom:12 }}>
                      <div style={{ overflow:"hidden" }}>
                        <label style={LBL}>Employee</label>
                        <div style={{ overflow:"hidden", borderRadius:8 }}>
                          <select value={overrideEid||""} onChange={function(e){setOverrideEid(Number(e.target.value)||null);}} style={{ ...INP, width:"100%", maxWidth:"100%", boxSizing:"border-box" }}>
                            <option value="">Select employee...</option>
                            {emps.map(function(e){ return <option key={e.id} value={e.id}>{e.name}</option>; })}
                          </select>
                        </div>
                      </div>
                      <div style={{ overflow:"hidden" }}>
                        <label style={LBL}>Punch type</label>
                        <div style={{ overflow:"hidden", borderRadius:8 }}>
                          <select value={overrideType} onChange={function(e){setOverrideType(e.target.value);}} style={{ ...INP, width:"100%", maxWidth:"100%", boxSizing:"border-box" }}>
                            <option value="in">Clock In</option>
                            <option value="out">Clock Out</option>
                            <option value="lunch_out">Lunch Out</option>
                            <option value="lunch_in">Lunch In</option>
                          </select>
                        </div>
                      </div>
                      <div style={{ overflow:"hidden" }}>
                        <label style={LBL}>Date</label>
                        <div style={{ overflow:"hidden", borderRadius:8 }}>
                          <input type="date" value={overrideDate} onChange={function(e){setOverrideDate(e.target.value);}} style={{ ...INP, width:"100%", maxWidth:"100%", boxSizing:"border-box" }} />
                        </div>
                      </div>
                      <div style={{ overflow:"hidden" }}>
                        <label style={LBL}>Time</label>
                        <div style={{ overflow:"hidden", borderRadius:8 }}>
                          <input type="time" value={overrideTime} onChange={function(e){setOverrideTime(e.target.value);}} style={{ ...TINP, width:"100%", maxWidth:"100%", boxSizing:"border-box" }} />
                        </div>
                      </div>
                    </div>
                    <div style={{ overflow:"hidden" }}>
                      <button onClick={addOverridePunch} style={{ ...BTN, width:"100%", padding:"11px", fontSize:14, fontWeight:700, boxSizing:"border-box" }}>&#10010; Add Punch</button>
                    </div>
                  </div>

                  {/* Currently clocked in */}
                  <div style={{ marginBottom:22 }}>
                    <div style={{ fontSize:13, fontWeight:700, color:T.text, marginBottom:11 }}>Currently clocked in ({clockedInNow.length})</div>
                    {clockedInNow.length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:22 }}>Nobody clocked in right now</div>}
                    <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(220px,1fr))", gap:10 }}>
                      {clockedInNow.map(function(item){
                        var elapsed = ((Date.now()-item.since)/3600000).toFixed(1);
                        return (
                          <div key={item.emp.id} style={{ ...CARD, border:"1px solid var(--x6EE7B7)", background:T.successL }}>
                            <div style={{ display:"flex", alignItems:"center", gap:9, marginBottom:8 }}>
                              <div style={{ width:32, height:32, borderRadius:"50%", background:colorFor(item.emp.id), display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:700, color:"white" }}>{initials(item.emp.name)}</div>
                              <div>
                                <div style={{ fontSize:13, fontWeight:600, color:T.text }}>{item.emp.name}</div>
                                <div style={{ fontSize:11, color:item.onBreak?"var(--x854D0E)":T.muted, fontWeight:item.onBreak?600:400 }}>{item.onBreak ? "On lunch" : item.emp.role}</div>
                              </div>
                            </div>
                            <div style={{ display:"flex", justifyContent:"space-between", fontSize:12, marginBottom:10 }}>
                              <span style={{ color:T.muted }}>Since {new Date(item.since).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})}</span>
                              <span style={{ fontWeight:700, color:T.success }}>{elapsed}h</span>
                            </div>
                            <button onClick={function(){forceClockOut(item.emp.id,item.emp.name);}} style={{ ...GBTN, width:"100%", fontSize:12, color:T.danger, borderColor:"var(--xFCA5A5)", padding:"6px" }}>
                              Force Clock Out
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* All time records */}
                  <div>
                    <div style={{ fontSize:13, fontWeight:700, color:T.text, marginBottom:11 }}>All Time Records</div>
                    {Object.keys(summary).length===0 && <div style={{ ...CARD, textAlign:"center", color:T.faint, fontSize:13, padding:26 }}>No records yet.</div>}
                    <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
                      {Object.values(summary).map(function(s){
                        var emp = emps.find(function(e){ return e.id===s.eid; });
                        // Pair each clock-in with the next clock-out; lunch pauses the clock.
                        // Extra "out" punches with no matching "in" are ignored.
                        var ms = 0, openIn = null;
                        s.records.forEach(function(p){
                          if (p.type==="in" || p.type==="lunch_in") { if (p.type==="in" || openIn===null) openIn = p.ts; }
                          else if ((p.type==="out" || p.type==="lunch_out") && openIn!==null) { ms += p.ts - openIn; openIn = null; }
                        });
                        return (
                          <div key={s.eid} style={CARD}>
                            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10, flexWrap:"wrap", gap:8 }}>
                              <div style={{ display:"flex", alignItems:"center", gap:9 }}>
                                <div style={{ width:32, height:32, borderRadius:"50%", background:colorFor(s.eid), display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:700, color:"white" }}>{emp?initials(emp.name):s.ename[0]}</div>
                                <div>
                                  <div style={{ fontSize:13, fontWeight:600 }}>{emp?emp.name:s.ename}</div>
                                  <div style={{ fontSize:11, color:T.faint }}>{emp&&emp.role}</div>
                                </div>
                              </div>
                              <div style={{ textAlign:"right" }}>
                                <div style={{ fontSize:16, fontWeight:800, color:T.accent }}>{(ms/3600000).toFixed(1)}h</div>
                                <div style={{ fontSize:10, color:T.faint }}>total logged</div>
                              </div>
                            </div>
                            <div style={{ display:"flex", flexDirection:"column", gap:5 }}>
                              {s.records.slice().reverse().map(function(p){
                                var t  = new Date(p.ts);
                                var st = getPunchStatus(p, shiftDefs);
                                var isEditing = editingPunchId === p.id;
                                return (
                                  <div key={p.id} style={{ borderRadius:8, border:"1px solid "+st.border, background:st.bg, marginBottom:2, overflow:"hidden" }}>
                                    {isEditing ? (
                                      <div style={{ padding:"8px 10px" }}>
                                        <div style={{ fontSize:11, fontWeight:700, color:st.color, marginBottom:7 }}>Edit punch — {st.label}</div>
                                        <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:7, marginBottom:8 }}>
                                          <div>
                                            <label style={{ ...LBL, fontSize:9 }}>Date</label>
                                            <input type="date" value={editPunchDate} onChange={function(e){setEditPunchDate(e.target.value);}} style={{ ...INP, fontSize:12, padding:"5px 8px" }} />
                                          </div>
                                          <div>
                                            <label style={{ ...LBL, fontSize:9 }}>Time</label>
                                            <input type="time" value={editPunchTime} onChange={function(e){setEditPunchTime(e.target.value);}} style={{ ...TINP, fontSize:12, padding:"5px 8px" }} />
                                          </div>
                                        </div>
                                        <div style={{ display:"flex", gap:6 }}>
                                          <button onClick={function(){saveEditPunch(p.id);}} style={{ ...BTN, fontSize:11, padding:"5px 12px" }}>Save</button>
                                          <button onClick={function(){setEditingPunchId(null);}} style={{ ...GBTN, fontSize:11, padding:"5px 12px" }}>Cancel</button>
                                          <button onClick={function(){deletePunch(p.id);}} style={{ ...GBTN, fontSize:11, padding:"5px 12px", color:T.danger, borderColor:"var(--xFCA5A5)", marginLeft:"auto" }}>Delete</button>
                                        </div>
                                      </div>
                                    ) : (
                                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", padding:"6px 10px" }}>
                                        <div style={{ display:"flex", gap:8, alignItems:"center" }}>
                                          <span style={{ fontSize:11, fontWeight:700, color:st.color }}>{st.label}</span>
                                          <span style={{ fontSize:12, color:T.muted }}>{t.toLocaleDateString()} {t.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})}</span>
                                          {p.overrideBy && <span style={{ fontSize:10, color:T.faint, fontStyle:"italic" }}>&#9998; {p.overrideBy}</span>}
                                          {p.editedBy   && <span style={{ fontSize:10, color:T.faint, fontStyle:"italic" }}>&#9998; edited</span>}
                                        </div>
                                        <button onClick={function(){
                                          setEditingPunchId(p.id);
                                          setEditPunchTime(String(t.getHours()).padStart(2,"0")+":"+String(t.getMinutes()).padStart(2,"0"));
                                          setEditPunchDate(t.toISOString().slice(0,10));
                                        }} style={{ background:"none", border:"none", cursor:"pointer", fontSize:13, color:T.faint, padding:"2px 6px" }}>&#9998;</button>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })()}


    {/* Shift-window availability modal */}
    {shiftAvailEmp && (function(){
      var emp = emps.find(function(e){ return e.id===shiftAvailEmp; });
      if (!emp) return null;
      var sa = emp.shiftAvail || {};
      var availDays = emp.avail;
      return (
        <div className="sr-backdrop" style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.55)", zIndex:300, display:"flex", alignItems:"flex-start", justifyContent:"center", padding:"20px 16px", overflowY:"auto" }} onClick={function(){setShiftAvailEmp(null);}}>
          <div className="sr-sheet" style={{ background:T.surface, borderRadius:14, padding:22, width:"100%", maxWidth:400, boxSizing:"border-box", boxShadow:"0 24px 64px rgba(0,0,0,0.2)" }} onClick={function(e){e.stopPropagation();}}>
            <div style={{ fontWeight:700, fontSize:16, marginBottom:4 }}>Shift availability — {emp.name.split(" ")[0]}</div>
            <div style={{ fontSize:12, color:T.muted, marginBottom:18 }}>For each working day, select which shifts they can do. Leave all checked to allow any shift.</div>
            {availDays.length === 0 && <div style={{ color:T.faint, fontSize:13, textAlign:"center", padding:16 }}>No available days set. Toggle days on the employee card first.</div>}
            <div style={{ display:"flex", flexDirection:"column", gap:14 }}>
              {availDays.map(function(d){
                var dayShifts = sa[d] || shiftDefs.map(function(s){ return s.id; }); // default = all
                return (
                  <div key={d} style={{ background:T.bg, borderRadius:10, padding:"12px 14px", border:"1px solid "+T.border }}>
                    <div style={{ fontSize:12, fontWeight:700, color:T.text, marginBottom:10 }}>{d}</div>
                    <div style={{ display:"flex", flexDirection:"column", gap:7 }}>
                      {shiftDefs.map(function(s){
                        var sc = shiftColor(s.id);
                        var checked = dayShifts.indexOf(s.id) >= 0;
                        return (
                          <button key={s.id} onClick={function(){
                            var curSA = {...(emp.shiftAvail||{})};
                            var curDay = curSA[d] ? curSA[d].slice() : shiftDefs.map(function(x){ return x.id; });
                            var newDay = checked
                              ? curDay.filter(function(x){ return x!==s.id; })
                              : curDay.concat([s.id]);
                            curSA[d] = newDay;
                            setEmps(function(p){ return p.map(function(e){
                              if (e.id !== emp.id) return e;
                              return {...e, shiftAvail:curSA};
                            }); });
                            supabase.from("employees").update({ shift_avail: curSA }).eq("id", emp.id).then(function(res){
                             if (res.error) console.error("shift_avail sync failed:", res.error);
                            });
                          }} style={{ display:"flex", alignItems:"center", gap:10, padding:"8px 10px", borderRadius:8, border:"1px solid "+(checked?sc.border:T.border), background:checked?sc.bg:T.surface, cursor:"pointer", textAlign:"left", fontFamily:"inherit" }}>
                            <div style={{ width:16, height:16, borderRadius:4, border:"2px solid "+(checked?sc.dot:T.faint), background:checked?sc.dot:"transparent", display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0 }}>
                              {checked && <span style={{ color:"white", fontSize:10, fontWeight:700 }}>&#10003;</span>}
                            </div>
                            <div>
                              <div style={{ fontSize:12, fontWeight:600, color:checked?sc.text:T.muted }}>{s.label}</div>
                              <div style={{ fontSize:10, color:T.faint }}>{to12(s.start)} - {to12(s.end)}</div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            <div style={{ marginTop:18, display:"flex", gap:8 }}>
              <button onClick={function(){setShiftAvailEmp(null); showT(emp.name.split(" ")[0]+"'s shift availability saved");}} style={{ ...BTN, flex:1, padding:"10px" }}>Save</button>
              <button onClick={function(){
                setEmps(function(p){ return p.map(function(e){ return e.id===emp.id?{...e,shiftAvail:{}}:e; }); });
                setShiftAvailEmp(null);
                showT("Shift restrictions cleared","info");
                supabase.from("employees").update({ shift_avail: {} }).eq("id", emp.id).then(function(res){
                 if (res.error) console.error("shift_avail clear sync failed:", res.error);
                });
              }} style={{ ...GBTN, padding:"10px 14px", fontSize:12 }}>Clear all</button>
            </div>
          </div>
        </div>
      );
    })()}

    {/* Edit Shift modal */}
    {editShift && (
      <div className="sr-backdrop" style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.5)", zIndex:300, display:"flex", alignItems:"center", justifyContent:"center", padding:20 }} onClick={function(){setEditShift(null);}}>
        <div className="sr-sheet" style={{ ...CARD, maxWidth:380, width:"100%", padding:24, overflow:"hidden" }} onClick={function(e){e.stopPropagation();}}>
          <div style={{ fontWeight:700, fontSize:17, marginBottom:18 }}>Edit Shift</div>
          <div style={{ marginBottom:12 }}>
            <label style={LBL}>Shift name</label>
            <input value={editShift.label} onChange={function(e){ setEditShift(function(p){return {...p,label:e.target.value};}); }} style={INP} />
          </div>
          <div className="time-grid" style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:10, marginBottom:12 }}>
            <div>
              <label style={LBL}>Start time</label>
              <input type="time" value={editShift.start} onChange={function(e){ setEditShift(function(p){return {...p,start:e.target.value};}); }} style={TINP} />
            </div>
            <div>
              <label style={LBL}>End time</label>
              <input type="time" value={editShift.end} onChange={function(e){ setEditShift(function(p){return {...p,end:e.target.value};}); }} style={TINP} />
            </div>
          </div>
          <label style={{ display:"flex", alignItems:"center", gap:8, fontSize:13, color:T.text, marginBottom:14, cursor:"pointer" }}>
            <input type="checkbox" checked={!!editShift.paidLunch} onChange={function(e){ var v=e.target.checked; setEditShift(function(p){return {...p,paidLunch:v};}); }} />
            Paid lunch <span style={{ color:T.faint, fontSize:12 }}>(don't take 30 min off this shift's hours)</span>
          </label>
          <div style={{ marginBottom:20 }}>
            <label style={LBL}>Color theme</label>
            <div style={{ display:"flex", gap:8, flexWrap:"wrap", marginTop:6 }}>
              {["Morning 6-2","Day 9-5","Evening 2-10","Night 10-6"].map(function(cid){
                var sc = SC[cid]; var active = editShift.color===cid;
                return (
                  <button key={cid} onClick={function(){ setEditShift(function(p){return {...p,color:cid};}); }} style={{ width:32, height:32, borderRadius:"50%", border:"3px solid "+(active?sc.dot:"transparent"), background:sc.bg, cursor:"pointer", display:"flex", alignItems:"center", justifyContent:"center", boxShadow:active?"0 0 0 2px "+sc.dot+"55":"none" }}>
                    <div style={{ width:14, height:14, borderRadius:"50%", background:sc.dot }} />
                  </button>
                );
              })}
            </div>
          </div>
          <div style={{ display:"flex", gap:8 }}>
            <button onClick={function(){
              if (!editShift.label.trim()) { showT("Shift name required","error"); return; }
              setShiftDefs(function(p){ return p.map(function(x,j){ return j===editShift.idx ? {...x, label:editShift.label, start:editShift.start, end:editShift.end, color:editShift.color, paidLunch:!!editShift.paidLunch} : x; }); });
              showT(editShift.label+" saved");
              supabase.from("shift_defs").update({ label:editShift.label, start_time:editShift.start, end_time:editShift.end, color:editShift.color, paid_lunch:!!editShift.paidLunch }).eq("id", editShift.id).then(function(res){
               if (res.error) { console.error("shift_defs update failed:", res.error); showT("Saved locally, but the server save failed","error"); }
              });
              setEditShift(null);
            }} style={{ ...BTN, flex:1, padding:"10px" }}>Save Changes</button>
            <button onClick={function(){setEditShift(null);}} style={{ ...GBTN, padding:"10px 16px" }}>Cancel</button>
            {shiftDefs.length > 1 && (
              <button onClick={function(){
                setShiftDefs(function(p){ return p.filter(function(x,j){ return j!==editShift.idx; }); });
                setEditShift(null);
                showT("Shift removed","info");
                supabase.from("shift_defs").delete().eq("id", editShift.id).then(function(res){
                 if (res.error) console.error("shift_defs delete failed:", res.error);
                });
              }} style={{ ...GBTN, padding:"10px 16px", color:T.danger, borderColor:"var(--xFCA5A5)" }}>Delete</button>
            )}
          </div>
        </div>
      </div>
    )}

    {/* Cell note modal */}
    {editNote && (function(){
      var recent = [];
      Object.keys(cellNotes).forEach(function(k){ var v = cellNotes[k]; if (v && recent.indexOf(v) < 0 && v !== editNote.text) recent.push(v); });
      recent = recent.slice(0, 4);
      function save(text){
        var t = (text || "").trim().slice(0, 40);
        var iso = dayToISODate(weekOff, editNote.day); var key = iso+"_"+editNote.eid;
        if (!t) {
          setCellNotes(function(p){ var n={...p}; delete n[key]; return n; });
          supabase.from("schedule_notes").delete().eq("property_id", user.property_id).eq("work_date", iso).eq("employee_id", editNote.eid)
            .then(function(res){ if (res.error) { console.error("note delete failed:", res.error); showT("Removed locally, but the server save failed","error"); } });
          showT("Note removed","info");
        } else {
          setCellNotes(function(p){ var n={...p}; n[key]=t; return n; });
          supabase.from("schedule_notes").upsert({ property_id:user.property_id, work_date:iso, employee_id:editNote.eid, note:t, updated_at:new Date().toISOString() }, { onConflict:"property_id,work_date,employee_id" })
            .then(function(res){ if (res.error) { console.error("note save failed:", res.error); showT("Saved locally, but the server save failed","error"); } });
          showT((editNote.empName||"Employee").split(" ")[0]+"'s "+editNote.day+": "+t);
        }
        setEditNote(null);
      }
      return (
      <div className="sr-backdrop" style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.5)", zIndex:300, display:"flex", alignItems:"center", justifyContent:"center", padding:20 }} onClick={function(){ setEditNote(null); }}>
        <div className="sr-sheet" style={{ ...CARD, maxWidth:360, width:"100%", padding:24, overflow:"hidden" }} onClick={function(e){ e.stopPropagation(); }}>
          <div style={{ fontWeight:700, fontSize:16, marginBottom:4 }}>Note</div>
          <div style={{ fontSize:12, color:T.muted, marginBottom:14 }}>{(editNote.empName||"").split(" ")[0]} — {editNote.day}. Shows in the cell and in their My Schedule. Doesn't count as a shift here.</div>
          <label style={LBL} htmlFor="cell-note-input">Text</label>
          <input id="cell-note-input" autoFocus maxLength={40} value={editNote.text} placeholder="e.g. La Jolla, Training, Meeting 2p" onChange={function(e){ var v=e.target.value; setEditNote(function(p){ return {...p, text:v}; }); }} onKeyDown={function(e){ if (e.key === "Enter") save(editNote.text); }} style={{ ...TINP, marginBottom:10 }} />
          {recent.length > 0 && (
            <div style={{ display:"flex", flexWrap:"wrap", gap:6, marginBottom:16 }}>
              {recent.map(function(r){ return <button key={r} onClick={function(){ save(r); }} style={{ ...GBTN, fontSize:12, padding:"6px 10px", minHeight:32 }}>{r}</button>; })}
            </div>
          )}
          <div style={{ display:"flex", gap:8, marginTop:recent.length ? 0 : 6 }}>
            <button onClick={function(){ save(editNote.text); }} style={{ ...BTN, flex:1, padding:"10px" }}>Save</button>
            {cellNotes[dayToISODate(weekOff, editNote.day)+"_"+editNote.eid] && <button onClick={function(){ save(""); }} style={{ ...GBTN, padding:"10px 14px", color:T.danger }}>Remove</button>}
            <button onClick={function(){ setEditNote(null); }} style={{ ...GBTN, padding:"10px 14px" }}>Cancel</button>
          </div>
        </div>
      </div>
      );
    })()}

    {/* Custom shift time override modal */}
    {editOverride && (
      <div className="sr-backdrop" style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.5)", zIndex:300, display:"flex", alignItems:"center", justifyContent:"center", padding:20 }} onClick={function(){setEditOverride(null);}}>
        <div className="sr-sheet" style={{ ...CARD, maxWidth:340, width:"100%", padding:24, overflow:"hidden" }} onClick={function(e){e.stopPropagation();}}>
          <div style={{ fontWeight:700, fontSize:16, marginBottom:4 }}>Custom time</div>
          <div style={{ fontSize:12, color:T.muted, marginBottom:18 }}>{editOverride&&editOverride.empName&&editOverride.empName.split(" ")[0]} — {editOverride&&editOverride.day} (this week only)</div>
          <div className="time-grid" style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:12, marginBottom:20 }}>
            <div>
              <label style={LBL}>Start</label>
              <input type="time" value={editOverride?editOverride.start:""} onChange={function(e){setEditOverride(function(p){return {...p,start:e.target.value};});}} style={TINP} />
            </div>
            <div>
              <label style={LBL}>End</label>
              <input type="time" value={editOverride?editOverride.end:""} onChange={function(e){setEditOverride(function(p){return {...p,end:e.target.value};});}} style={TINP} />
            </div>
          </div>
          <div style={{ display:"flex", gap:8 }}>
            <button onClick={function(){
              if (!editOverride) return;
              var ovKey = overrideKey(weekOff, editOverride.day, editOverride.eid);
              setShiftOverrides(function(p){ var n={...p}; n[ovKey]={start:editOverride.start,end:editOverride.end}; return n; });
              supabase.from("shift_overrides").upsert({
               property_id: user.property_id,
               work_date: dayToISODate(weekOff, editOverride.day),
               employee_id: editOverride.eid,
               start_time: editOverride.start,
               end_time: editOverride.end,
              }, { onConflict: "property_id,work_date,employee_id" }).then(function(res){
               if (res.error) { console.error("override save failed:", res.error); showT("Saved locally, but the server save failed","error"); }
              });
              showT((editOverride.empName||"Employee").split(" ")[0]+"'s "+editOverride.day+" updated to "+to12(editOverride.start)+"-"+to12(editOverride.end));
              setEditOverride(null);
            }} style={{ ...BTN, flex:1, padding:"10px" }}>Save</button>
            <button onClick={function(){setEditOverride(null);}} style={{ ...GBTN, flex:1, padding:"10px" }}>Cancel</button>
          </div>
        </div>
      </div>
    )}

 </div>
 </div>
 </div>
 </div>
 );
}


// ── Export for Claude sandbox ──
export default App;
