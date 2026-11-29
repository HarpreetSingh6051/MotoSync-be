import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Point at an isolated local backend with migration 012. This test creates two riders.
const origin = process.env.RIDER_AUTH_TEST_API;
test("rider register, guest upgrade and single-use refresh", {skip: !origin}, async () => {
  const root = new URL(origin);
  assert.ok(["localhost","127.0.0.1","[::1]"].includes(root.hostname));
  const email = randomUUID()+"@test.invalid";
  const registration = {name:"Integration rider",email,password:randomUUID()};
  async function post(path,body={},accessToken) {
    const response=await fetch(root.href.replace(/\/$/,"")+"/auth/"+path,{
      method:"POST",headers:{"Content-Type":"application/json",...(accessToken?{Authorization:"Bearer "+accessToken}:{})},
      body:JSON.stringify(body)
    });
    return {status:response.status, data:await response.json().catch(()=>null)};
  }
  const guest=await post("guest");
  assert.equal(guest.status,201);
  const user=await post("upgrade-guest",registration,guest.data.accessToken);
  assert.equal(user.status,201);assert.equal(user.data.user.id,guest.data.user.id);
  assert.equal(user.data.user.isGuest,false);
  assert.equal((await post("refresh",{refreshToken:guest.data.refreshToken})).status,401);
  assert.equal((await post("register",registration)).status,409);
  const login=await post("login",{email,password:registration.password});assert.equal(login.status,200);
  const attempts=await Promise.all([1,2].map(()=>post("refresh",{refreshToken:login.data.refreshToken})));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,401]);
  const rotated=attempts.find(r=>r.status===200).data;
  assert.equal((await post("logout",{refreshToken:rotated.refreshToken})).status,204);
  assert.equal((await post("refresh",{refreshToken:rotated.refreshToken})).status,401);
  assert.equal((await post("register",{...registration,email:randomUUID()+"@test.invalid"})).status,201);
});
