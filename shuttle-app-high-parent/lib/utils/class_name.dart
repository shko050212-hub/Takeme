/// 배정된 반 이름. 비어 있거나 '미배정'이면 null.
/// 화면에서 이름 옆에 `(반이름)` 괄호를 붙일 때, 반이 있을 때만 붙이기 위해 쓴다. (반이 없으면 빈 괄호가 남지 않게)
String? assignedClassName(String? raw) {
  final t = raw?.trim() ?? '';
  if (t.isEmpty || t == '미배정') return null;
  return t;
}
