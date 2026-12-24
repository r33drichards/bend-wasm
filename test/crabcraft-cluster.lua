-- Lua 5.4, no third-party Lua packages. Pass the build parent directory.
-- Only ComputerCraft services are simulated. Each node runs its own unmodified
-- CrabCraft host modules and each worker loads the real WasmCraft bundle.
local builds = assert(arg[1], "expected build directory")
local host = assert(os.getenv("CRABCRAFT_ROOT")) .. "/host/"
local workloads = { "traversal", "bloom", "answer", "kernel", "filter", "fib", "map-reduce" }

local function read(path)
  local f = assert(io.open(path, "rb"))
  local bytes = f:read("a")
  f:close()
  return bytes
end

local bundle = read(assert(os.getenv("WASMCRAFT_ROOT")) .. "/dist/wasmcraft.lua")
local function artifact(name, suffix)
  return read(builds .. "/" .. name .. "/" .. name .. "." .. suffix)
end

-- Modem messages cross a machine boundary, including binary strings.
local function copy(v)
  if type(v) ~= "table" then return v end
  local out = {}
  for k, x in pairs(v) do out[k] = copy(x) end
  return out
end

local nodes, hosts, now = {}, {}, 0
local routed, compiled, warm = {}, {}, {}
local function node(label)
  local id = #nodes + 1
  local n = { files = {}, events = {}, timers = {}, label = label }
  nodes[id] = n
  local files = n.files
  local env = setmetatable({ package = {} }, { __index = _G })
  env._G = env
  local loaded = {}
  function env.require(name)
    if not loaded[name] then
      loaded[name] = assert(loadfile(host .. name .. ".lua", "t", env))(name) or true
    end
    return loaded[name]
  end
  function env.loadfile(path)
    return load(assert(files[path], path), "@" .. path, "t", env)
  end
  env.fs = {
    exists = function(path) return files[path] ~= nil end,
    makeDir = function(path) files[path] = true end,
    delete = function(path) files[path] = nil end,
    open = function(path, mode)
      if mode:sub(1, 1) == "w" then files[path] = "" end
      if not files[path] then return nil end
      return {
        write = function(data) files[path] = files[path] .. data end,
        readAll = function() return files[path] end, close = function() end
      }
    end
  }
  -- The host uses io.open for gateway discovery and its local id cache.
  env.io = { open = function(path, mode)
    local h = env.fs.open(path, mode)
    if not h then return nil end
    return { read = h.readAll, write = function(_, s) h.write(s) end, close = h.close }
  end }
  local seq = 0
  env.os = {
    getComputerLabel = function() return label end,
    getComputerID = function() return id end,
    clock = function() return now end, time = function() return now end,
    pullEvent = coroutine.yield, pullEventRaw = coroutine.yield,
    queueEvent = function(...) table.insert(n.events, table.pack(...)) end,
    startTimer = function(seconds)
      seq = seq + 1
      n.timers[seq] = now + seconds
      return seq
    end
  }
  env.peripheral = { find = function(kind, fn)
    if kind == "modem" then fn("back") end
  end }
  env.rednet = {
    open = function(side) assert(side == "back"); n.open = true end,
    host = function(proto, name) hosts[proto .. ":" .. name] = id end,
    lookup = function(proto, name) return hosts[proto .. ":" .. name] end,
    send = function(to, msg, proto)
      assert(n.open and nodes[to].open)
      if msg.type == "invoke" and id == 1 then
        assert(to == 2 or to == 3, "unexpected worker")
        routed[to] = (routed[to] or 0) + 1
      end
      nodes[to].env.os.queueEvent("rednet_message", id, copy(msg), proto)
      return true
    end,
    receive = function(proto, timeout)
      local timer = timeout and env.os.startTimer(timeout)
      while true do
        local ev, sender, msg, protocol = env.os.pullEvent()
        if ev == "rednet_message" and protocol == proto then
          if timer then n.timers[timer] = nil end
          return sender, msg, protocol
        elseif ev == "timer" and timer == sender then return nil end
      end
    end
  }
  function env.print(s)
    n.lastPrint = s
    print(label .. " | " .. s)
    assert(not s:match("task error:") and not s:match("FAILED"), s)
    local workload, count = s:match("worker: '([^']+)' transpiled (%d+) fns")
    if workload then
      assert(not s:match("%(%d+ interp%)"), s)
      assert(not compiled[workload] and tonumber(count) > 0, "unexpected warm cache: " .. workload)
      compiled[workload] = id
    end
    local name = s:match("worker: '([^']+)' %(reactor%) warm")
    if name then
      assert(compiled[name] == id and not warm[name], "unexpected reactor load: " .. name)
      warm[name] = id
    end
  end
  n.env = env
  return n
end

local function boot(n, fn, ...)
  n.thread = coroutine.create(fn)
  n.env.os.queueEvent(...)
end

local gateway = node("gw")
boot(gateway, assert(loadfile(host .. "gateway.lua", "t", gateway.env)), "gw")
for i = 1, 2 do
  local worker = node("worker" .. i)
  worker.files.wasmcraft = bundle
  for _, name in ipairs(workloads) do worker.files[name .. ".wasm"] = artifact(name, "wasm") end
  boot(worker, assert(loadfile(host .. "worker.lua", "t", worker.env)), "gw", "--slots", "4")
end

local function checkList(actual, expected)
  assert(type(actual) == "table" and #actual == #expected, "unexpected list length")
  for i, x in ipairs(expected) do assert(actual[i] == x, "unexpected word at " .. i) end
end

local client = node("client")
boot(client, function()
  local c = client.env.require("client").connect("gw")
  assert(#c:list().workers == 2, "workers did not register")
  for count, name in ipairs(workloads) do
    for _, ext in ipairs({"yml", "json"}) do client.files[name .. "." .. ext] = artifact(name, ext) end
    assert(loadfile(host .. "crb.lua", "t", client.env))("deploy", name .. ".yml", "-g", "gw")
    -- Let the assignment and its heartbeat converge before reserving the
    -- next slot. A previous heartbeat may still describe that slot as free.
    local timer = client.env.os.startTimer(5)
    repeat local _, t = client.env.os.pullEvent("timer") until t == timer
    local list = c:list()
    assert(#list.workloads == count, "missing deployment: " .. name)
    for _, w in ipairs(list.workloads) do
      assert(w.state == "running" and warm[w.name] == w.worker, "failed placement: " .. w.name)
    end
  end

  local proxy = {}
  for _, name in ipairs(workloads) do
    local schema, err = c:schema(name)
    assert(schema == client.files[name .. ".json"], err or "schema mismatch for " .. name)
    proxy[name] = c:workload(name)
    local method = name == "answer" and "run" or "process"
    assert(proxy[name].__schema.functions["crab:" .. name .. "/compute@0.1.0#" .. method])
  end
  assert(proxy.traversal.process{x={1,2,3,4}} == 42)
  assert(proxy.answer.run{} == 42)
  assert(proxy.kernel.run{x=5} == 22)
  checkList(proxy.kernel.process{x={1,2}}, {10,13})
  checkList(proxy.bloom.process{keys={17,23,41,59}, queries={17,58,41,7}, widths={4,4,4,4}}, {1,0,1,0})

  -- Reject uneven inputs in the reactor, then reuse that very same slot.
  local ok, err = pcall(proxy.bloom.process, {keys={17}, queries={17,58}, widths={4}})
  assert(not ok and tostring(err):match("input lengths differ"), "unexpected reply: " .. tostring(err))
  checkList(proxy.bloom.process{keys={17,23,41,59}, queries={7,41,58,17}, widths={4,4,4,4}}, {0,1,0,1})
  assert(proxy.traversal.process{x={0xffffffff,0x7fffffff,0}} == 2147483651)
  assert(proxy.answer.run{} == 42)
  assert(proxy.kernel.run{x=0xffffffff} == 4)
  checkList(proxy.kernel.process{x={}}, {})
  -- A multi-byte list length and full-width U32 arguments exercise CMVAL.
  local words, results = {}, {}
  for i = 1, 130 do
    words[i] = 0xffffffff - i
    results[i] = (words[i] * 3 + 7) % 0x100000000
  end
  checkList(proxy.kernel.process{x=words}, results)
  checkList(proxy.filter.process{x={2,3,4,5,6}}, {3,5})
  checkList(proxy.fib.process{x={0,1,2,10}}, {0,1,1,55})
  ok, err = pcall(proxy.fib.run, {x=66})
  assert(not ok and tostring(err):match("maxDepth"), tostring(err))
  assert(proxy.fib.run{x=8} == 21)
  ok, err = pcall(proxy["map-reduce"].process, {x={1,2,3}})
  assert(not ok and tostring(err):match("power of two"), tostring(err))
  assert(proxy["map-reduce"].process{x={42,43,40,41}} == 18)

  -- Bypass the typed proxy to exercise invalid raw frames on the wire.
  local function raw(func, bytes)
    return c:request{type="invoke", name="kernel", func=func, params=bytes}
  end
  local bad = raw("missing", "")
  assert(not bad.ok and bad.err == "unknown function: missing", tostring(bad.err))
  bad = raw("crab:kernel/compute@0.1.0#run", string.char(128))
  assert(not bad.ok and bad.err:match("truncated"), tostring(bad.err))
  assert(loadfile(host .. "crb.lua", "t", client.env))("invoke", "kernel", "run", "x=5", "-g", "gw")
  assert(tonumber(client.lastPrint) == 22, "unexpected crb output: " .. tostring(client.lastPrint))
  assert(routed[2] and routed[3] and routed[2] + routed[3] == 21, "expected 12 routed calls")
  print("PASS: 7 warm reactors, 2 workers, 21 routed calls including five rejected inputs")
end)

-- Deliver queued events in turns. Jump the virtual clock only when all
-- computers are waiting. Bound the simulation so lost messages fail the test.
for _ = 1, 10000 do
  local idle = true
  for _, n in ipairs(nodes) do
    local ev = table.remove(n.events, 1)
    if ev then
      idle = false
      if not n.filter or n.filter == ev[1] then
        local ok, filter = coroutine.resume(n.thread, table.unpack(ev, 1, ev.n))
        if not ok then error(n.label .. ": " .. debug.traceback(n.thread, tostring(filter))) end
        if coroutine.status(n.thread) == "dead" then
          if n == client then return end
          error(n.label .. " stopped unexpectedly")
        end
        n.filter = filter
      end
    end
  end
  if idle then
    local deadline = math.huge
    for _, n in ipairs(nodes) do
      for _, t in pairs(n.timers) do deadline = math.min(deadline, t) end
    end
    assert(deadline < math.huge, "cluster deadlock")
    now = deadline
    for _, n in ipairs(nodes) do
      for timer, t in pairs(n.timers) do
        if t <= now then n.env.os.queueEvent("timer", timer); n.timers[timer] = nil end
      end
    end
  end
end
error("cluster exceeded event budget")
