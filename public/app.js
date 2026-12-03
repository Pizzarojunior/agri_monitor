let data;
let authMode = "login";
let yieldModel;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error || "Request failed");
    error.code = body.code;
    throw error;
  }
  return body;
}

async function loadData() {
  data = await api("/api/dashboard");
  renderAll();
  loadYieldMetrics();
}

function statusForZone(zone) {
  if (!zone.reading) return ["No readings", "info"];
  if (zone.reading.moisture < zone.moistureThreshold) return ["Dry", "warning"];
  if (zone.reading.moisture > 75) return ["Wet", "info"];
  return ["Normal", "good"];
}

function renderAll() {
  $("#sidebarName").textContent = data.user.name;
  $("#todayLabel").textContent = new Intl.DateTimeFormat("en", { weekday:"long", month:"long", day:"numeric" }).format(new Date());
  $("#emptyFarm").hidden = data.farms.length > 0;
  $("#dashboardData").hidden = data.farms.length === 0;
  renderMetrics();
  renderWeather();
  renderZones();
  renderAlerts();
  renderIrrigation();
  renderActivities();
  renderReports();
  renderMoistureTrend();
  drawBarChart($("#waterChart"), data.history.map(item => item.waterUsed), "#79a3af");
}

function showAuth() {
  data = null;
  $("#appShell").hidden = true;
  $("#authScreen").hidden = false;
  renderChatHistory([]);
  $("#authError").textContent = "";
  $("#authError").classList.remove("auth-success");
  $("#authForm").reset();
  $("#verifyForm").reset();
  setAuthMode("login");
}

function showApp(user) {
  $("#authScreen").hidden = true;
  $("#appShell").hidden = false;
  const initials = user.name.split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase();
  $("#sidebarName").textContent = user.name;
  $("#headerAvatar").textContent = initials;
}

function setAuthMode(mode) {
  authMode = mode;
  $("#authError").textContent = "";
  $("#authError").classList.remove("auth-success");
  const registering = mode === "register";
  const verifying = mode === "verify";
  $("#authTitle").textContent = verifying ? "Verify your email" : registering ? "Create your account" : "Welcome back";
  $("#authDescription").textContent = verifying
    ? "Enter the one-time code we emailed you before signing in."
    : registering ? "Create an account to save and manage your farm data." : "Sign in to open your farm dashboard.";
  $(".auth-tabs").hidden = verifying;
  $("#authForm").hidden = verifying;
  $("#verifyForm").hidden = !verifying;
  $("#authNameField").hidden = !registering;
  $("#authNameField input").required = registering;
  $("#authForm [name='password']").autocomplete = registering ? "new-password" : "current-password";
  $("#authSubmit").textContent = registering ? "Create account" : "Sign in";
  $$(".auth-tabs button").forEach(button => button.classList.toggle("active", button.dataset.authMode === mode));
}

function showVerification(email) {
  setAuthMode("verify");
  $("#verifyForm [name='email']").value = email;
  $("#verifyEmailLabel").textContent = email;
  $("#verifyMessage").textContent = "";
  $("#verifyMessage").classList.remove("auth-success");
}

function renderMetrics() {
  const moisture = data.summary.soilMoisture == null ? "—" : `${data.summary.soilMoisture}%`;
  const temperature = data.summary.temperature == null ? "—" : `${data.summary.temperature}°C`;
  const humidity = data.summary.humidity == null ? "—" : `${data.summary.humidity}%`;
  const tank = data.summary.tankLevel == null ? "—" : `${Math.round(data.summary.tankLevel)}%`;
  const measuredZones = data.zones.filter(zone => zone.reading);
  const sensorDetail = measuredZones.length && measuredZones.every(zone => zone.reading.source === "simulated")
    ? "Simulated sensor · updates every 10 seconds"
    : "Average across measured zones";
  const cards = [
    ["Soil moisture", moisture, data.summary.soilMoisture == null ? "No reading entered" : sensorDetail, data.summary.soilMoisture != null && data.summary.soilMoisture < 35 ? "warning" : "good"],
    ["Temperature", temperature, data.summary.temperature == null ? "No reading entered" : sensorDetail, data.summary.temperature != null && data.summary.temperature > 33 ? "warning" : "good"],
    ["Humidity", humidity, data.summary.humidity == null ? "No reading entered" : sensorDetail, "good"],
    ["Water tank", tank, data.equipment?.tank ? `${data.equipment.tank.available} liters available` : "No tank data entered", data.summary.tankLevel != null && data.summary.tankLevel < 20 ? "warning" : "good"]
  ];
  $("#metricGrid").innerHTML = cards.map(([label,value,detail,type]) =>
    `<article class="metric-card ${type}"><div class="metric-label">${label}</div><div class="metric-value">${value}</div><small>${detail}</small></article>`
  ).join("");
  $("#alertBadge").textContent = data.summary.unreadAlerts;
  const hasReadings = data.zones.some(zone => zone.reading);
  const score = Math.max(20, Math.min(99, 100 - data.alerts.filter(a => !a.isRead).length * 4));
  $("#healthScore").textContent = hasReadings ? score : "—";
  $(".health-bars").hidden = !hasReadings;
}

function renderWeather() {
  const current = data.weather?.current;
  if (!current) {
    $("#weatherContent").innerHTML = data.farms.length
      ? '<p class="empty-note">Waiting for live weather at your saved farm location. Check your internet connection if this continues.</p>'
      : '<p class="empty-note">Set up a farm location to receive live outdoor temperature.</p>';
    return;
  }
  const updated = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(current.updatedAt));
  $("#weatherContent").innerHTML = `
    <div class="weather-main"><div><small class="reading-source">Live outdoor temperature · ${escapeHtml(current.source)}</small><br><span class="weather-temp">${current.temperature}°C</span><p>${escapeHtml(current.location)}</p></div><span class="weather-icon">⛅</span></div>
    <small class="weather-updated">Updated at ${escapeHtml(updated)}</small>`;
}

function renderZones() {
  $("#zoneMap").innerHTML = data.zones.map(zone => {
    const [status] = statusForZone(zone);
    const moisture = zone.reading ? `${zone.reading.moisture.toFixed(0)}%` : "No sensor data";
    return `<div class="map-zone"><div><i style="background:${escapeHtml(zone.color)}"></i><strong>${escapeHtml(zone.name)}</strong></div><span>${escapeHtml(zone.crop)} · ${moisture}</span><small>${status}</small></div>`;
  }).join("") || '<p class="empty-note">No zones added yet.</p>';

  $("#zoneCards").innerHTML = data.zones.map(zone => {
    const [status, type] = statusForZone(zone);
    const reading = zone.reading;
    const moisture = reading ? `${reading.moisture.toFixed(0)}%` : "—";
    const temperature = reading ? `${reading.temperature.toFixed(1)}°` : "—";
    const humidity = reading ? `${reading.humidity.toFixed(0)}%` : "—";
    const ph = reading ? reading.ph.toFixed(1) : "—";
    const readingSource = reading?.source === "simulated" ? "Simulated sensor · updates every 10 seconds" : reading ? "Manually entered reading" : "Waiting for sensor data";
    return `<article class="zone-card ${type}">
      <div class="zone-card-head"><div><strong>${escapeHtml(zone.name)}</strong><br><small>${escapeHtml(zone.crop)} · ${escapeHtml(zone.area)}</small></div><span class="activity-type">${status}</span></div>
      <div class="progress"><i style="width:${reading ? Math.max(0, Math.min(100, reading.moisture)) : 0}%"></i></div>
      <div class="zone-readings">
        <div><strong>${moisture}</strong><small>Moisture</small></div>
        <div><strong>${temperature}</strong><small>Temperature</small></div>
        <div><strong>${humidity}</strong><small>Humidity</small></div>
        <div><strong>${ph}</strong><small>Soil pH</small></div>
      </div>
      <small class="reading-source">${readingSource}</small>
      <div class="zone-actions">
        <button class="text-button" data-edit-zone="${escapeHtml(zone.id)}">Edit zone</button>
        <button class="danger" data-delete-zone="${escapeHtml(zone.id)}">Delete zone</button>
      </div>
      <button class="text-button" data-reading-zone="${escapeHtml(zone.id)}">Enter sensor readings</button>
    </article>`;
  }).join("") || '<article class="panel empty-note">No farms or zones yet. Set up your farm to begin.</article>';
}

function renderAlerts() {
  const recent = data.alerts.slice(0, 5);
  $("#recentAlerts").innerHTML = recent.map(alert =>
    `<div class="alert-row"><i class="alert-dot"></i><div><strong>${alert.title}</strong><small>${alert.message}</small></div></div>`
  ).join("") || '<p class="muted">No alerts</p>';

  $("#drawerAlerts").innerHTML = data.alerts.map(alert =>
    `<div class="alert-row" data-alert="${alert.id}" style="${alert.isRead ? "opacity:.55" : ""}">
      <i class="alert-dot"></i><div><strong>${alert.title}</strong><small>${alert.message}</small></div>
    </div>`
  ).join("");
}

function renderIrrigation() {
  const zonesMarkup = data.zones.map(zone => {
    const moisture = zone.reading ? `${zone.reading.moisture.toFixed(0)}% moisture` : "No sensor reading";
    return `<div class="irrigation-zone"><strong>${escapeHtml(zone.name)}</strong><br><small>${moisture}</small><button data-start-zone="${escapeHtml(zone.id)}" disabled>Equipment not configured</button></div>`;
  }).join("") || '<p class="empty-note">Add a farm and zone before setting up irrigation.</p>';
  $("#activityZone").innerHTML = `<option value="">All zones</option>` + data.zones.map(zone => `<option value="${escapeHtml(zone.id)}">${escapeHtml(zone.name)}</option>`).join("");
  $("#readingZone").innerHTML = data.zones.map(zone => `<option value="${escapeHtml(zone.id)}">${escapeHtml(zone.name)}</option>`).join("");

  if (!data.equipment) {
    $("#pumpStatus").textContent = "Not configured";
    $("#pumpDetail").textContent = "No pump data entered";
    $("#tankPercent").textContent = "—";
    $("#tankFill").style.height = "0%";
    $("#tankVolume").textContent = "No tank data entered";
    $("#flowRate").textContent = "—";
    $("#flowBars").innerHTML = "";
    $("#pumpOn").disabled = true;
    $("#pumpOff").disabled = true;
    $$("#modeControl button").forEach(button => { button.disabled = true; });
    $("#irrigationZones").innerHTML = zonesMarkup;
    return;
  }

  const pumpOn = data.equipment.pumpStatus === "ON";
  $("#pumpStatus").textContent = data.equipment.pumpStatus;
  $("#pumpDetail").textContent = pumpOn ? `Active: ${data.zones.find(z => z.id === data.equipment.activeZoneId)?.name || "Selected zone"}` : "No active zone";
  $("#pumpIcon").style.background = pumpOn ? "#dfeadd" : "#edf0e8";
  $("#pumpIcon").style.color = pumpOn ? "#2f6d43" : "#788179";
  $("#tankPercent").textContent = `${Math.round(data.equipment.tank.level)}%`;
  $("#tankFill").style.height = `${data.equipment.tank.level}%`;
  $("#tankVolume").textContent = `${Math.round(data.equipment.tank.available)} / ${data.equipment.tank.capacity} L`;
  $("#flowRate").textContent = data.equipment.flowRate.toFixed(1);
  $("#flowBars").innerHTML = Array.from({length:12}, (_,i) => `<i style="height:${pumpOn ? 20 + Math.random()*80 : 6}%"></i>`).join("");
  $$("#modeControl button").forEach(button => button.classList.toggle("active", (button.dataset.mode === "automatic") === data.equipment.automaticMode));
  $("#pumpOn").disabled = false;
  $("#pumpOff").disabled = false;
  $$("#modeControl button").forEach(button => { button.disabled = false; });
  $("#irrigationZones").innerHTML = data.zones.map(zone =>
    `<div class="irrigation-zone"><strong>${escapeHtml(zone.name)}</strong><br><small>${zone.reading ? `${zone.reading.moisture.toFixed(0)}% moisture` : "No sensor reading"}</small><button data-start-zone="${escapeHtml(zone.id)}" ${pumpOn || !zone.reading ? "disabled" : ""}>Start here</button></div>`
  ).join("");
  if (!data.zones.length) $("#irrigationZones").innerHTML = '<p class="empty-note">Add a farm and zone before setting up irrigation.</p>';
}

function renderActivities() {
  $("#activityList").innerHTML = data.activities.map(activity => {
    const zoneName = data.zones.find(zone => zone.id === activity.zoneId)?.name || activity.zoneName || (activity.zoneId ? "Deleted zone" : "All zones");
    return `<div class="activity-row"><span class="activity-type">${escapeHtml(activity.type)}</span><div><strong>${escapeHtml(activity.title)}</strong><small>${escapeHtml(zoneName)} · ${escapeHtml(activity.notes || "No notes")}</small></div><span>${escapeHtml(activity.date)}</span></div>`;
  }).join("") || '<p>No activities scheduled.</p>';
}

function renderReports() {
  const history = data.history.slice(-1)[0];
  $("#dailySummary").textContent = history ? `${history.avgMoisture}% average moisture` : "-";
  const formatMetric = (value, unit) => Number.isFinite(value) ? `${value}${unit}` : "Not recorded";
  $("#reportStats").innerHTML = history ? `
    <div class="report-stat"><span>Temperature</span><strong>${formatMetric(history.avgTemperature, "°C")}</strong></div>
    <div class="report-stat"><span>Humidity</span><strong>${formatMetric(history.avgHumidity, "%")}</strong></div>
    <div class="report-stat"><span>Water used</span><strong>${formatMetric(history.waterUsed, " L")}</strong></div>
    <div class="report-stat"><span>Rainfall</span><strong>${formatMetric(history.rainfall, " mm")}</strong></div>` : "";
}

function renderMoistureTrend() {
  const today = new Date();
  const start = new Date(today);
  if ($("#chartRange").value === "7 days") start.setDate(start.getDate() - 6);
  start.setHours(0, 0, 0, 0);
  const samples = data.history.filter(item => {
    const timestamp = Date.parse(item.timestamp);
    return Number.isFinite(timestamp) && timestamp >= start.getTime() && Number.isFinite(item.avgMoisture);
  });
  drawLineChart($("#moistureChart"), samples, "#4f8f57");

  const summary = $("#moistureTrendSummary");
  if (!samples.length) {
    summary.textContent = "No sensor readings in this range. Enter readings in Farm Zones to start tracking moisture.";
    return;
  }
  const latest = samples[samples.length - 1].avgMoisture;
  const min = Math.min(...samples.map(item => item.avgMoisture));
  const max = Math.max(...samples.map(item => item.avgMoisture));
  summary.textContent = min === max
    ? `Farm average is holding steady at ${latest}% across ${samples.length} ${samples.length === 1 ? "reading" : "readings"}.`
    : `Latest farm average: ${latest}% · range ${min}%–${max}% across ${samples.length} readings.`;
}

function drawLineChart(canvas, samples, color) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  canvas.width = rect.width * devicePixelRatio;
  canvas.height = rect.height * devicePixelRatio;
  ctx.scale(devicePixelRatio, devicePixelRatio);
  const w = rect.width, h = rect.height, left = 42, right = 12, top = 14, bottom = 28;
  ctx.clearRect(0,0,w,h);
  const values = samples.map(item => item.avgMoisture);
  let min = 0, max = 100;
  if (values.length) {
    min = Math.max(0, Math.floor(Math.min(...values) - 2));
    max = Math.min(100, Math.ceil(Math.max(...values) + 2));
    if (max <= min) max = Math.min(100, min + 1);
  }
  ctx.font = "11px Segoe UI, Arial, sans-serif";
  ctx.strokeStyle = "#edf0e8";
  ctx.fillStyle = "#788179";
  ctx.lineWidth = 1;
  for (let i=0;i<5;i++) {
    const y = top + i * (h - top - bottom) / 4;
    const label = max - i * (max - min) / 4;
    ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(w-right,y);ctx.stroke();
    ctx.textAlign = "left";
    ctx.fillText(`${label.toFixed(0)}%`, 4, y + 4);
  }
  if (!values.length) return;
  const point = (index) => ({
    x: values.length === 1 ? (left + w - right) / 2 : left + index * (w - left - right) / (values.length - 1),
    y: h - bottom - (values[index] - min) * (h - top - bottom) / Math.max(1, max - min)
  });
  ctx.beginPath();
  values.forEach((value,index) => {
    const current = point(index);
    index ? ctx.lineTo(current.x,current.y) : ctx.moveTo(current.x,current.y);
  });
  ctx.strokeStyle=color;ctx.lineWidth=3;ctx.lineJoin="round";ctx.stroke();
  if (values.length > 1) {
    ctx.lineTo(w-right,h-bottom);ctx.lineTo(left,h-bottom);ctx.closePath();
    ctx.fillStyle="rgba(79,143,87,.08)";ctx.fill();
  }
  const markerStep = Math.max(1, Math.ceil(values.length / 40));
  values.forEach((value,index) => {
    if (index % markerStep !== 0 && index !== values.length - 1) return;
    const current = point(index);
    ctx.beginPath();ctx.arc(current.x,current.y,index === values.length - 1 ? 3.5 : 2,0,Math.PI*2);
    ctx.fillStyle=color;ctx.fill();
  });
  if (samples.length > 1) {
    const formatDate = (timestamp) => {
      const date = new Date(timestamp);
      return $("#chartRange").value === "7 days"
        ? date.toLocaleDateString("en", { month: "short", day: "numeric" })
        : date.toLocaleTimeString("en", { hour: "numeric", minute: "2-digit" });
    };
    ctx.fillStyle = "#788179";
    ctx.textAlign = "left";ctx.fillText(formatDate(samples[0].timestamp),left,h-6);
    ctx.textAlign = "right";ctx.fillText(formatDate(samples[samples.length-1].timestamp),w-right,h-6);
  }
}

function drawBarChart(canvas, values, color) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const rect = canvas.getBoundingClientRect();
  canvas.width = rect.width * devicePixelRatio; canvas.height = 220 * devicePixelRatio;
  ctx.scale(devicePixelRatio,devicePixelRatio);
  const w=rect.width,h=220,pad=24,barW=(w-pad*2)/Math.max(1,values.length);
  ctx.clearRect(0,0,w,h);
  const max=Math.max(1,...values);
  values.forEach((value,index)=>{
    const bh=value/max*(h-pad*2);
    ctx.fillStyle=color;ctx.fillRect(pad+index*barW+4,h-pad-bh,barW-8,bh);
  });
}

function showView(name) {
  $$(".view").forEach(view => view.classList.remove("active"));
  $(`#${name}View`).classList.add("active");
  $$(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.view === name));
  const titles={overview:"Farm Overview",zones:"Farm Zones",irrigation:"Irrigation",crops:"Crop Health",activities:"Activities",reports:"Reports"};
  $("#pageTitle").textContent=titles[name];
  $(".sidebar").classList.remove("open");
  setTimeout(renderAll,30);
}

function toast(message) {
  $("#toast").textContent=message; $("#toast").classList.add("show");
  setTimeout(()=>$(" .toast".trim()).classList.remove("show"),2600);
}

$$(".nav-item").forEach(button => button.addEventListener("click",()=>showView(button.dataset.view)));
$$("[data-open-farm]").forEach(button=>button.addEventListener("click",()=>$("#farmDialog").showModal()));
$("#farmForm").addEventListener("submit",async event=>{
  event.preventDefault();
  $("#farmFormError").textContent="";
  const body=Object.fromEntries(new FormData(event.target).entries());
  try{
    await api("/api/farms",{method:"POST",body:JSON.stringify(body)});
    $("#farmDialog").close();
    event.target.reset();
    await loadData();
    showView("zones");
    toast("Farm details saved");
  }catch(error){
    $("#farmFormError").textContent=error.message;
  }
});
$("#zoneCards").addEventListener("click",event=>{
  const editButton=event.target.closest("[data-edit-zone]");
  if(editButton){
    const zone=data.zones.find(item=>item.id===editButton.dataset.editZone);
    if(!zone)return;
    const form=$("#zoneEditForm");
    form.elements.zoneId.value=zone.id;
    form.elements.name.value=zone.name;
    form.elements.crop.value=zone.crop;
    form.elements.area.value=zone.area;
    form.elements.soilType.value=zone.soilType||data.farms.find(farm=>farm.id===zone.farmId)?.soilType||"";
    form.elements.moistureThreshold.value=zone.moistureThreshold;
    $("#zoneEditError").textContent="";
    $("#zoneEditDialog").showModal();
    return;
  }
  const deleteButton=event.target.closest("[data-delete-zone]");
  if(deleteButton){
    const zone=data.zones.find(item=>item.id===deleteButton.dataset.deleteZone);
    if(!zone)return;
    const activePump=data.equipment?.activeZoneId===zone.id;
    const historyMessage=" Existing activity and alert history will be kept.";
    const pumpMessage=activePump?" Irrigation for this zone will stop.":"";
    if(!window.confirm(`Delete "${zone.name}"? Its sensor readings will be removed.${pumpMessage}${historyMessage}`))return;
    api(`/api/zones/${encodeURIComponent(zone.id)}`,{method:"DELETE"})
      .then(async()=>{await loadData();toast("Farm zone deleted");})
      .catch(error=>toast(error.message));
    return;
  }
  const button=event.target.closest("[data-reading-zone]");
  if(!button)return;
  $("#readingZone").value=button.dataset.readingZone;
  $("#readingFormError").textContent="";
  $("#readingDialog").showModal();
});
$("#zoneEditForm").addEventListener("submit",async event=>{
  event.preventDefault();
  $("#zoneEditError").textContent="";
  const values=Object.fromEntries(new FormData(event.target).entries());
  const zoneId=values.zoneId;
  delete values.zoneId;
  try{
    await api(`/api/zones/${encodeURIComponent(zoneId)}`,{method:"PUT",body:JSON.stringify(values)});
    $("#zoneEditDialog").close();
    await loadData();
    toast("Farm zone updated");
  }catch(error){
    $("#zoneEditError").textContent=error.message;
  }
});
$("#readingForm").addEventListener("submit",async event=>{
  event.preventDefault();
  $("#readingFormError").textContent="";
  const values=Object.fromEntries(new FormData(event.target).entries());
  const body={zoneId:values.zoneId};
  ["moisture","temperature","humidity","ph"].forEach(key=>{body[key]=Number(values[key]);});
  try{
    await api("/api/readings",{method:"POST",body:JSON.stringify(body)});
    $("#readingDialog").close();
    event.target.reset();
    await loadData();
    toast("Sensor readings saved");
  }catch(error){
    $("#readingFormError").textContent=error.message;
  }
});
$$("[data-auth-mode]").forEach(button=>button.addEventListener("click",()=>setAuthMode(button.dataset.authMode)));
$("#authForm").addEventListener("submit",async event=>{
  event.preventDefault();
  $("#authError").textContent="";
  const body=Object.fromEntries(new FormData(event.target).entries());
  try{
    const result=await api(`/api/auth/${authMode === "register" ? "register" : "login"}`,{method:"POST",body:JSON.stringify(body)});
    if(result.requiresVerification){
      showVerification(result.email);
    }else{
      showApp(result.user);
      await loadData();
      try{await loadChatHistory();}
      catch(error){toast(error.message);}
    }
  }catch(error){
    if(error.code==="EMAIL_NOT_VERIFIED"){
      showVerification(body.email);
      $("#verifyMessage").textContent=error.message;
    }else{
      $("#authError").textContent=error.message;
    }
  }
});
$("#verifyForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const body=Object.fromEntries(new FormData(event.target).entries());
  $("#verifyMessage").textContent="";
  try{
    await api("/api/auth/verify-email",{method:"POST",body:JSON.stringify(body)});
    showAuth();
    $("#authError").textContent="Email verified. Sign in to continue.";
    $("#authError").classList.add("auth-success");
    $("#authForm [name='email']").value=body.email;
  }catch(error){
    $("#verifyMessage").textContent=error.message;
  }
});
function appendChatMessage(role, content) {
  const message = document.createElement("div");
  message.className = `message ${role === "assistant" ? "bot" : "user"}`;
  message.textContent = content;
  $("#chatMessages").append(message);
  $("#chatMessages").scrollTop = $("#chatMessages").scrollHeight;
}

function renderChatHistory(messages) {
  const container = $("#chatMessages");
  container.replaceChildren();
  if (!messages.length) {
    appendChatMessage("assistant", "Hello! Ask me about a zone, moisture, irrigation, weather, alerts, or your farm trends.");
    return;
  }
  messages.forEach(message => appendChatMessage(message.role, message.content));
}

async function loadChatHistory() {
  const result = await api("/api/chat/history");
  renderChatHistory(result.messages);
}

$("#resendCode").addEventListener("click",async()=>{
  const email=$("#verifyForm [name='email']").value;
  $("#verifyMessage").textContent="";
  try{
    await api("/api/auth/resend-code",{method:"POST",body:JSON.stringify({email})});
    $("#verifyMessage").textContent="If the account is awaiting verification, a new code has been sent.";
    $("#verifyMessage").classList.add("auth-success");
  }catch(error){
    $("#verifyMessage").textContent=error.message;
    $("#verifyMessage").classList.remove("auth-success");
  }
});
$("#logoutButton").addEventListener("click",async()=>{
  try{await api("/api/auth/logout",{method:"POST"});}finally{showAuth();}
});
$("#alertsButton").addEventListener("click",()=>$("#alertsDrawer").classList.add("open"));
$("#closeAlerts").addEventListener("click",()=>$("#alertsDrawer").classList.remove("open"));
$("#readAll").addEventListener("click",async()=>{await api("/api/alerts/read-all",{method:"POST"});await loadData();toast("All alerts marked as read");});
$("#drawerAlerts").addEventListener("click",async event=>{
  const row=event.target.closest("[data-alert]");
  if(!row)return;
  await api(`/api/alerts/${row.dataset.alert}/read`,{method:"POST"});await loadData();
});
$("#mobileMenu").addEventListener("click",()=>$(".sidebar").classList.toggle("open"));
$("[data-go='alerts']").addEventListener("click",()=>$("#alertsDrawer").classList.add("open"));

$$("[data-mode]").forEach(button=>button.addEventListener("click",async()=>{
  await api("/api/irrigation",{method:"POST",body:JSON.stringify({mode:button.dataset.mode})});
  await loadData();toast(`${button.dataset.mode === "automatic" ? "Automatic" : "Manual"} mode enabled`);
}));

$("#pumpOn").addEventListener("click",async()=>pumpAction("on"));
$("#pumpOff").addEventListener("click",async()=>pumpAction("off"));
$("#chartRange").addEventListener("change",renderMoistureTrend);
async function pumpAction(action,zoneId) {
  try {await api("/api/irrigation",{method:"POST",body:JSON.stringify({action,zoneId})});await loadData();toast(action==="on"?"Pump started":"Pump stopped");}
  catch(error){toast(error.message);}
}
$("#irrigationZones").addEventListener("click",event=>{
  const button=event.target.closest("[data-start-zone]");
  if(button)pumpAction("on",button.dataset.startZone);
});

$("#chooseImage").addEventListener("click",()=>$("#cropImage").click());
$("#cropImage").addEventListener("change",async event=>{
  const file=event.target.files[0]; if(!file)return;
  if(file.size>8*1024*1024){toast("Image exceeds 8 MB");return;}
  const reader=new FileReader();
  reader.onload=async()=>{
    toast("Analyzing crop image...");
    const diagnosis=await api("/api/image-analysis",{method:"POST",body:JSON.stringify({image:reader.result,crop:"Uploaded crop"})});
    $("#diagnosisResult").innerHTML=`<strong>${diagnosis.label}</strong><p>Confidence: ${diagnosis.confidence}%</p><p>${diagnosis.action}</p>`;
    await loadData();
  };
  reader.readAsDataURL(file);
});

$("#addActivity").addEventListener("click",()=>$("#activityDialog").showModal());
$$("[data-close-dialog]").forEach(button=>button.addEventListener("click",()=>{
  const dialog=document.getElementById(button.dataset.closeDialog);
  if(dialog?.open)dialog.close();
}));
$("#activityForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const form=new FormData(event.target);
  await api("/api/activities",{method:"POST",body:JSON.stringify(Object.fromEntries(form.entries()))});
  $("#activityDialog").close();await loadData();toast("Activity added");
});
$("#chatToggle").addEventListener("click",async()=>{
  const opening=!$("#chatWindow").classList.contains("open");
  $("#chatWindow").classList.toggle("open");
  if(opening){
    try{await loadChatHistory();}
    catch(error){toast(error.message);}
  }
});
$("#closeChat").addEventListener("click",()=>$("#chatWindow").classList.remove("open"));
$("#chatForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const input=$("#chatInput");
  const message=input.value.trim();
  if(!message)return;
  appendChatMessage("user",message);
  input.value="";
  try{
    const result=await api("/api/chat",{method:"POST",body:JSON.stringify({message})});
    appendChatMessage("assistant",result.reply);
  }catch(error){
    appendChatMessage("assistant",error.message);
  }
});

let liveRefreshErrorShown = false;
setInterval(async()=>{
  if(!data || document.hidden)return;
  try{
    data=await api("/api/dashboard");
    renderAll();
    liveRefreshErrorShown=false;
  }catch(error){
    if(!liveRefreshErrorShown){
      toast(`Live dashboard update failed: ${error.message}`);
      liveRefreshErrorShown=true;
    }
  }
},10000);

async function loadYieldMetrics(){
  try{
    const model=await api("/api/yield/model");
    if(!yieldModel) configureYieldForm(model);
    yieldModel=model;
    $("#yieldMetrics").innerHTML=`${model.evaluation.holdoutYear} held-out R-squared: ${(model.evaluation.r2*100).toFixed(2)}%<br>MAPE-based score: ${model.evaluation.accuracyPercent.toFixed(2)}%`;
  }catch(error){
    $("#yieldMetrics").textContent="Model not trained";
  }
}

function configureYieldForm(model){
 const form=$("#yieldForm");
 const cropSelect=form.elements.Crop;
 const regionSelect=form.elements.Region;
 const districtSelect=form.elements.District;
 cropSelect.innerHTML=model.inputs.crops.map(value=>`<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
 regionSelect.innerHTML=model.inputs.regions.map(value=>`<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
 const updateDistricts=()=>{
   const districts=model.inputs.districtsByRegion[regionSelect.value]||[];
   districtSelect.innerHTML=districts.map(value=>`<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
 };
 regionSelect.addEventListener("change",updateDistricts);
 updateDistricts();
 const year=form.elements.Year;
 year.min=model.inputs.minimumYear;
 year.max=model.inputs.maximumYear;
 year.value=model.inputs.maximumYear;
 const land=form.elements.Land_hectares;
 land.min=model.inputs.minimumLandHectares;
 land.max=model.inputs.maximumLandHectares;
 land.value=Math.max(model.inputs.minimumLandHectares,Math.min(model.inputs.maximumLandHectares,200));
 $("#yieldDataNote").textContent=`Based on ${model.dataset.trainingRows.toLocaleString()} Ghana records from ${model.dataset.years[0]} to ${model.dataset.years[1]}. Estimates are limited to the years and land-area range represented in this dataset.`;
}

$("#yieldForm").addEventListener("submit",async event=>{
  event.preventDefault();
  const body=Object.fromEntries(new FormData(event.target).entries());
  try{
    const result=await api("/api/yield/predict",{method:"POST",body:JSON.stringify(body)});
    $("#yieldResult").innerHTML=`Estimated yield: <strong>${result.predictedYield}</strong> tonnes per hectare`;
  }catch(error){
    $("#yieldResult").textContent=error.message;
  }
});

function escapeHtml(value){
  return String(value).replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"})[char]);
}

window.addEventListener("resize",()=>{if(data)renderAll();});
(async()=>{
  try{
    const result=await api("/api/auth/me");
    if(result.user){
      showApp(result.user);
      await loadData();
      try{await loadChatHistory();}
      catch(error){toast(error.message);}
    }else{
      showAuth();
    }
  }catch(error){
    showAuth();
  }
})();
