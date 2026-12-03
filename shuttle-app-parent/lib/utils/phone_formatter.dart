import 'package:flutter/services.dart';

/// 숫자만 입력 가능하며 최대 11자리(하이픈 포함 13자) 3-4-4 형태(123-1234-1234)로 자동 포맷팅합니다.
class PhoneNumberFormatter extends TextInputFormatter {
  @override
  TextEditingValue formatEditUpdate(TextEditingValue oldValue, TextEditingValue newValue) {
    final digits = newValue.text.replaceAll(RegExp(r'[^0-9]'), '');
    final clipped = digits.length > 11 ? digits.substring(0, 11) : digits;

    final buf = StringBuffer();
    for (int i = 0; i < clipped.length; i++) {
      if (i == 3 || i == 7) buf.write('-');
      buf.write(clipped[i]);
    }
    final formatted = buf.toString();
    return TextEditingValue(
      text: formatted,
      selection: TextSelection.collapsed(offset: formatted.length),
    );
  }
}
