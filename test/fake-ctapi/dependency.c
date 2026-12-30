/* The DLL the fake CtApi.dll is linked with */
__declspec(dllexport) int fake_dependency(void) { return 42; }
