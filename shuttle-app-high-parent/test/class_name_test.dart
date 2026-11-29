import 'package:flutter_test/flutter_test.dart';
import 'package:shuttle_app_parent/utils/class_name.dart';

void main() {
  test('반 이름이 있으면 그대로(앞뒤 공백만 정리)', () {
    expect(assignedClassName('햇살반'), '햇살반');
    expect(assignedClassName('  새싹2반 '), '새싹2반');
  });

  test('비어 있거나 공백뿐이면 없는 것으로 본다 (빈 괄호가 남지 않게)', () {
    expect(assignedClassName(null), isNull);
    expect(assignedClassName(''), isNull);
    expect(assignedClassName('   '), isNull);
  });

  test("'미배정'은 반이 정해지지 않은 것", () {
    expect(assignedClassName('미배정'), isNull);
    expect(assignedClassName(' 미배정 '), isNull);
  });
}
