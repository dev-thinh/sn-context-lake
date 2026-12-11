import "dotenv/config";

const { SN_INSTANCE, SN_USERNAME, SN_PASSWORD } = process.env;

if (!SN_INSTANCE || !SN_USERNAME || !SN_PASSWORD) {
  console.error("Missing required environment variables in .env (SN_INSTANCE, SN_USERNAME, SN_PASSWORD).");
  process.exit(1);
}

const baseUrl = SN_INSTANCE.replace(/\/$/, "");
const query = new URLSearchParams({
  sysparm_query: "collection=incident^active=true",
  sysparm_fields: "sys_id,name,when,order,sys_updated_on",
  sysparm_limit: "3",
});

const url = `${baseUrl}/api/now/table/sys_script?${query.toString()}`;
const authHeader = "Basic " + Buffer.from(`${SN_USERNAME}:${SN_PASSWORD}`).toString("base64");

async function testConnection() {
  console.log(`Connecting to: ${baseUrl} ...`);

  const response = await fetch(url, {
    headers: {
      Authorization: authHeader,
      Accept: "application/json",
    },
  });

  console.log(`HTTP Status: ${response.status}`);

  if (!response.ok) {
    const text = await response.text();
    console.error("Connection failed:", text.slice(0, 300));
    process.exit(1);
  }

  const data = await response.json();
  const rules = data.result || [];

  console.log(`Successfully fetched ${rules.length} active Business Rules for table 'incident':`);
  console.table(rules);
}

testConnection().catch((err) => {
  console.error("Network error or invalid URL:", err.message);
  if (err.cause) {
    console.error("Root cause code:", err.cause.code || "N/A");
    console.error("Root cause message:", err.cause.message || err.cause);
  }
  process.exit(1);
});