// Lets the dashboard's Refresh button run the calendar sync straight away.
//
// Add this as its own file in the same Apps Script project as the calendar sync, then
// Deploy -> New deployment -> Web app, "Execute as: Me", "Who has access: Anyone".
// Put the web app URL (ends in /exec) into SYNC_URL in index.html.
//
// "Anyone" only means Google lets the request in. Nothing runs unless the request carries
// a current Supabase sign-in for one of the two dashboard accounts.

var SYNC_NOW = {
  SUPABASE_URL: "https://uilytgubukiinyrqrltj.supabase.co",
  // The publishable key, already public in index.html. Not the service role key.
  PUBLISHABLE_KEY: "sb_publishable_WK5p8tUAsNLEqnmxVT7Eag_2EVNbi7V",
  // Same two ids as ALLOWED_USER_IDS in index.html.
  ALLOWED_USER_IDS: [
    "babb06b5-b5e0-4436-8b72-bc5556814956",
    "80ee6bad-92f7-4536-8db2-9c645d24f4b1"
  ]
};

function doPost(e) {
  try {
    var token = JSON.parse(e.postData.contents).token;
    if (!isDashboardOwner_(token)) return syncNowReply_({ok: false, error: "not authorised"});

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(30000)) return syncNowReply_({ok: false, error: "a sync is already running"});
    try {
      runAllSyncsNow();
    } finally {
      lock.releaseLock();
    }
    return syncNowReply_({ok: true});
  } catch (err) {
    Logger.log("Sync now failed: " + err);
    return syncNowReply_({ok: false, error: "sync failed, see the Apps Script executions log"});
  }
}

// Asks Supabase who the token belongs to; a made-up or expired token gets a non-200.
function isDashboardOwner_(token) {
  if (!token) return false;
  var response = UrlFetchApp.fetch(SYNC_NOW.SUPABASE_URL + "/auth/v1/user", {
    headers: {apikey: SYNC_NOW.PUBLISHABLE_KEY, Authorization: "Bearer " + token},
    muteHttpExceptions: true
  });
  if (response.getResponseCode() !== 200) return false;
  return SYNC_NOW.ALLOWED_USER_IDS.indexOf(JSON.parse(response.getContentText()).id) > -1;
}

function syncNowReply_(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}
