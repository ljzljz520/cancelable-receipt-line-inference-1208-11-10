#include <node_api.h>
#include <malloc.h>

static napi_value Trim(napi_env env, napi_callback_info info) {
  int r = malloc_trim(0);
  napi_value out;
  napi_create_int32(env, r, &out);
  return out;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "mallocTrim", NAPI_AUTO_LENGTH, Trim, NULL, &fn);
  napi_set_named_property(env, exports, "mallocTrim", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
