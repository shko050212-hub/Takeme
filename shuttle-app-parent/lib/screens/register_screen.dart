import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/api_service.dart';
import '../utils/phone_formatter.dart';

class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key});

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  static const _relations = ['모', '부', '조모', '조부', '외조모', '외조부', '기타'];

  String _selectedRole = 'PARENT';
  String _childGender = '남';
  String _childBirthDate = '';
  String _parent1Relation = '모';
  String _parent2Relation = '부';

  final _authCodeController = TextEditingController();
  final _nameController = TextEditingController();
  final _parentNameController = TextEditingController();
  final _parentPhoneController = TextEditingController();
  final _guardian2NameController = TextEditingController();
  final _guardian2PhoneController = TextEditingController();
  final _allergiesController = TextEditingController();
  final _emailController = TextEditingController();
  final _verifyCodeController = TextEditingController();
  final _passwordController = TextEditingController();
  final _passwordConfirmController = TextEditingController();

  bool _isEmailSent = false;
  bool _isEmailVerified = false;
  bool _isLoading = false;

  String _deriveAgeLabel(String birthDate) {
    final parts = birthDate.split('-');
    if (parts.length != 3) return '';
    final y = int.tryParse(parts[0]);
    final m = int.tryParse(parts[1]);
    final d = int.tryParse(parts[2]);
    if (y == null || m == null || d == null) return '';
    final now = DateTime.now();
    var age = now.year - y;
    if (now.month < m || (now.month == m && now.day < d)) age -= 1;
    if (age < 0) age = 0;
    return '만 $age세';
  }

  Future<void> _pickBirthDate() async {
    final initial = DateTime.tryParse(_childBirthDate) ?? DateTime(DateTime.now().year - 5, 1, 1);
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(2005),
      lastDate: DateTime.now(),
    );
    if (picked != null) {
      final y = picked.year.toString().padLeft(4, '0');
      final m = picked.month.toString().padLeft(2, '0');
      final d = picked.day.toString().padLeft(2, '0');
      setState(() => _childBirthDate = '$y-$m-$d');
    }
  }

  @override
  void dispose() {
    _authCodeController.dispose();
    _nameController.dispose();
    _parentNameController.dispose();
    _parentPhoneController.dispose();
    _guardian2NameController.dispose();
    _guardian2PhoneController.dispose();
    _allergiesController.dispose();
    _emailController.dispose();
    _verifyCodeController.dispose();
    _passwordController.dispose();
    _passwordConfirmController.dispose();
    super.dispose();
  }

  void _showMessage(String message, {bool isError = true}) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(message),
        backgroundColor: isError ? Colors.red.shade700 : const Color(0xFF10B981),
      ),
    );
  }

  bool _validatePassword(String pw) {
    final regex = RegExp(r'^(?=.*[A-Za-z])(?=.*\d)(?=.*[@$!%*#?&])[A-Za-z\d@$!%*#?&]{8,}$');
    return regex.hasMatch(pw);
  }

  Future<void> _handleSendVerification() async {
    final email = _emailController.text.trim();
    if (!email.contains('@')) {
      _showMessage('유효한 이메일을 입력해주세요.');
      return;
    }

    setState(() => _isLoading = true);
    final res = await ApiService().sendVerificationEmail(email);
    setState(() => _isLoading = false);

    if (res['success'] == true) {
      setState(() => _isEmailSent = true);
      _showMessage('인증 코드가 이메일로 전송되었습니다. 메일함을 확인해주세요.', isError: false);
    } else {
      _showMessage(res['message'] ?? '인증 메일 전송 실패');
    }
  }

  Future<void> _handleVerifyCode() async {
    final email = _emailController.text.trim();
    final code = _verifyCodeController.text.trim();
    if (code.isEmpty) {
      _showMessage('인증코드를 입력해주세요.');
      return;
    }

    setState(() => _isLoading = true);
    final res = await ApiService().verifyEmailCode(email, code);
    setState(() => _isLoading = false);

    if (res['success'] == true) {
      setState(() => _isEmailVerified = true);
      _showMessage('이메일 인증이 완료되었습니다.', isError: false);
    } else {
      _showMessage(res['message'] ?? '인증 코드가 올바르지 않습니다.');
    }
  }

  Future<void> _handleRegister() async {
    if (!_isEmailVerified) {
      _showMessage('먼저 이메일 인증을 완료해주세요.');
      return;
    }
    if (_authCodeController.text.trim().isEmpty) {
      _showMessage('기관 인증코드를 입력해주세요.');
      return;
    }
    if (_nameController.text.trim().isEmpty) {
      if (_selectedRole == 'HOMEROOM_TEACHER') {
        _showMessage('담임교사 성명을 입력해주세요.');
      } else if (_selectedRole == 'SHUTTLE_TEACHER') {
        _showMessage('차량선생님 성명을 입력해주세요.');
      } else if (_selectedRole == 'PARENT') {
        _showMessage('원아 이름을 입력해주세요.');
      } else {
        _showMessage('기사님 성명을 입력해주세요.');
      }
      return;
    }
    if (_selectedRole == 'PARENT') {
      if (_childBirthDate.trim().isEmpty) {
        _showMessage('원아 생년월일을 선택해주세요.');
        return;
      }
      if (_parentNameController.text.trim().isEmpty || _parentPhoneController.text.trim().isEmpty) {
        _showMessage('보호자 1(본인) 성함과 연락처를 모두 입력해주세요.');
        return;
      }
      if (_guardian2NameController.text.trim().isEmpty || _guardian2PhoneController.text.trim().isEmpty) {
        _showMessage('보호자 2(비상연락망) 성함과 연락처를 모두 입력해주세요.');
        return;
      }
    }
    final pw = _passwordController.text;
    if (!_validatePassword(pw)) {
      _showMessage('비밀번호는 영문, 숫자, 특수문자를 모두 포함하여 8자 이상이어야 합니다.');
      return;
    }
    if (pw != _passwordConfirmController.text) {
      _showMessage('비밀번호 확인이 일치하지 않습니다.');
      return;
    }

    setState(() => _isLoading = true);

    final payloadName = _selectedRole == 'PARENT' ? _parentNameController.text.trim() : _nameController.text.trim();
    final res = await ApiService().register(
      email: _emailController.text.trim(),
      password: pw,
      name: payloadName,
      targetName: _nameController.text.trim(),
      authCode: _authCodeController.text.trim(),
      role: _selectedRole,
      gender: _selectedRole == 'PARENT' ? _childGender : null,
      birthDate: _selectedRole == 'PARENT' ? _childBirthDate : null,
      phone: _selectedRole == 'PARENT' ? _parentPhoneController.text.trim() : null,
      parentRelation: _selectedRole == 'PARENT' ? _parent1Relation : null,
      guardian2Name: _selectedRole == 'PARENT' ? _guardian2NameController.text.trim() : null,
      guardian2Relation: _selectedRole == 'PARENT' ? _parent2Relation : null,
      guardian2Phone: _selectedRole == 'PARENT' ? _guardian2PhoneController.text.trim() : null,
      allergies: _selectedRole == 'PARENT' ? _allergiesController.text.trim() : null,
    );

    setState(() => _isLoading = false);

    if (res['success'] == true) {
      if (!mounted) return;
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (ctx) => AlertDialog(
          title: const Text('회원가입 완료', style: TextStyle(fontWeight: FontWeight.bold)),
          content: Text(res['message'] ?? '회원가입이 정상적으로 완료되었습니다.'),
          actions: [
            ElevatedButton(
              onPressed: () {
                Navigator.pop(ctx);
                Navigator.pop(context);
              },
              style: ElevatedButton.styleFrom(backgroundColor: const Color(0xFF2563EB)),
              child: const Text('로그인으로 이동', style: TextStyle(color: Colors.white)),
            ),
          ],
        ),
      );
    } else {
      _showMessage(res['message'] ?? '회원가입에 실패했습니다.');
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFF8FAFC),
      appBar: AppBar(
        title: const Text('회원가입', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 18, color: Color(0xFF1E293B))),
        backgroundColor: Colors.white,
        elevation: 0,
        centerTitle: true,
        leading: IconButton(
          icon: const Icon(Icons.arrow_back_ios_new, size: 20, color: Color(0xFF64748B)),
          onPressed: () => Navigator.pop(context),
        ),
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(1),
          child: Container(color: const Color(0xFFF1F5F9), height: 1),
        ),
      ),
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 20),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  // Info Card
                  Container(
                    padding: const EdgeInsets.all(16),
                    decoration: BoxDecoration(
                      color: const Color(0xFFEFF6FF),
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: const Color(0xFFBFDBFE)),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: const [
                        Text(
                          '기관 인증코드가 필요합니다',
                          style: TextStyle(fontWeight: FontWeight.w800, color: Color(0xFF1E40AF), fontSize: 15),
                        ),
                        SizedBox(height: 4),
                        Text(
                          '안전한 통학 관리를 위해 관리자님이 발급하신 기관 인증코드를 입력해야 가입이 진행됩니다.',
                          style: TextStyle(fontSize: 12, color: Color(0xFF3B82F6), height: 1.4),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 24),

                  // Role Fixed for Parent App
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                    decoration: BoxDecoration(
                      color: const Color(0xFFEFF6FF),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: const Color(0xFFBFDBFE)),
                    ),
                    child: const Row(
                      children: [
                        Icon(Icons.family_restroom_rounded, color: Color(0xFF2563EB), size: 22),
                        SizedBox(width: 10),
                        Text(
                          '학부모님 전용 회원가입',
                          style: TextStyle(fontWeight: FontWeight.bold, color: Color(0xFF2563EB), fontSize: 14),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 10),

                  // Role Description Banner
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                    decoration: BoxDecoration(
                      color: const Color(0xFFF1F5F9),
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: const Color(0xFFE2E8F0)),
                    ),
                    child: Text(
                      _selectedRole == 'HOMEROOM_TEACHER'
                          ? '유치원 교실 담임교사: 학급 알림장 사진/공지 등록 및 학부모 소통을 담당합니다.'
                          : (_selectedRole == 'SHUTTLE_TEACHER'
                              ? '통학차량 차량선생님: 셔틀버스 원아 탑승 명단 확인, 결석 처리 및 탑승 QR 체크를 담당합니다.'
                              : (_selectedRole == 'PARENT'
                                  ? '원아 학부모: 자녀 통학 실시간 위치 확인 및 출결 결석 신청을 이용할 수 있습니다.'
                                  : '셔틀 운전 기사님: 통학차량 안전 운행 및 실시간 내비게이션 경로 안내를 이용할 수 있습니다.')),
                      style: const TextStyle(fontSize: 11, color: Color(0xFF475569), height: 1.4),
                    ),
                  ),
                  const SizedBox(height: 16),

                  // Auth Code
                  const Text('기관 인증코드', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  _buildTextField(_authCodeController, '예: TAKEME123'),
                  const SizedBox(height: 16),

                  // Name Field
                  Text(
                    _selectedRole == 'HOMEROOM_TEACHER'
                        ? '담임교사 성명'
                        : (_selectedRole == 'SHUTTLE_TEACHER'
                            ? '차량선생님 성명'
                            : (_selectedRole == 'PARENT' ? '원아 이름' : '기사님 성명')),
                    style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155)),
                  ),
                  const SizedBox(height: 6),
                  _buildTextField(
                    _nameController,
                    _selectedRole == 'HOMEROOM_TEACHER'
                        ? '유치원에 등록된 담임교사 성명 (예: 김선생)'
                        : (_selectedRole == 'SHUTTLE_TEACHER'
                            ? '유치원에 등록된 차량선생님 성명 (예: 박교사)'
                            : (_selectedRole == 'PARENT' ? '유치원에 등록된 원아 이름 (예: 홍길동)' : '유치원에 등록된 기사님 성명 (예: 박기사)')),
                  ),
                  const SizedBox(height: 16),

                  // Parent & Child verification fields (if parent)
                  if (_selectedRole == 'PARENT') ...[
                    // 원아 성별
                    const Text('원아 성별', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 8,
                      children: ['남', '여'].map((g) => ChoiceChip(
                        label: Text(g, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
                        selected: _childGender == g,
                        onSelected: (_) => setState(() => _childGender = g),
                      )).toList(),
                    ),
                    const SizedBox(height: 14),

                    // 원아 생년월일 (나이 자동 유추)
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        const Text('원아 생년월일', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                        if (_deriveAgeLabel(_childBirthDate).isNotEmpty)
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                            decoration: BoxDecoration(
                              color: const Color(0xFFEFF6FF),
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(color: const Color(0xFFBFDBFE)),
                            ),
                            child: Text(
                              _deriveAgeLabel(_childBirthDate),
                              style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w800, color: Color(0xFF1D4ED8)),
                            ),
                          ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    InkWell(
                      onTap: _pickBirthDate,
                      borderRadius: BorderRadius.circular(12),
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
                        decoration: BoxDecoration(
                          color: Colors.white,
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(color: const Color(0xFFE2E8F0)),
                        ),
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            Text(
                              _childBirthDate.isEmpty ? '생년월일 선택 (YYYY-MM-DD)' : _childBirthDate,
                              style: TextStyle(
                                fontSize: 13,
                                color: _childBirthDate.isEmpty ? const Color(0xFF94A3B8) : const Color(0xFF0F172A),
                                fontWeight: _childBirthDate.isEmpty ? FontWeight.normal : FontWeight.w700,
                              ),
                            ),
                            const Icon(Icons.calendar_today_rounded, size: 18, color: Color(0xFF64748B)),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 16),

                    // 보호자 2인 안내
                    Container(
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: const Color(0xFFF8FAFC),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: const Color(0xFFCBD5E1)),
                      ),
                      child: const Text(
                        '보호자 2명을 입력해 주세요. 2명 중 1명이라도 유치원에 등록된 보호자 정보와 일치하면 본인 인증이 완료됩니다.',
                        style: TextStyle(fontSize: 11, color: Color(0xFF475569), height: 1.4),
                      ),
                    ),
                    const SizedBox(height: 12),

                    // 보호자 1 (가입자 본인)
                    const Text('보호자 1 (가입자 본인)', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w800, color: Color(0xFF1E40AF))),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: _relations.map((r) => ChoiceChip(
                        label: Text(r, style: const TextStyle(fontSize: 12)),
                        selected: _parent1Relation == r,
                        onSelected: (_) => setState(() => _parent1Relation = r),
                      )).toList(),
                    ),
                    const SizedBox(height: 8),
                    _buildTextField(_parentNameController, '보호자 1 성함 (예: 김영희)'),
                    const SizedBox(height: 8),
                    _buildTextField(_parentPhoneController, '보호자 1 연락처 (예: 010-1234-5678)', keyboardType: TextInputType.phone),
                    const SizedBox(height: 16),

                    // 보호자 2 (추가 보호자 / 비상연락망)
                    const Text('보호자 2 (추가 보호자 / 비상연락망)', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w800, color: Color(0xFF4338CA))),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: _relations.map((r) => ChoiceChip(
                        label: Text(r, style: const TextStyle(fontSize: 12)),
                        selected: _parent2Relation == r,
                        onSelected: (_) => setState(() => _parent2Relation = r),
                      )).toList(),
                    ),
                    const SizedBox(height: 8),
                    _buildTextField(_guardian2NameController, '보호자 2 성함 (예: 홍판서)'),
                    const SizedBox(height: 8),
                    _buildTextField(_guardian2PhoneController, '보호자 2 연락처 (예: 010-9876-5432)', keyboardType: TextInputType.phone),
                    const SizedBox(height: 16),

                    // Allergy Input
                    const Text('원아 알레르기 정보 (선택사항)', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                    const SizedBox(height: 6),
                    _buildTextField(_allergiesController, '식품/약품 알레르기 (예: 땅콩, 복숭아, 유제품 등)'),
                    const SizedBox(height: 16),
                  ],

                  // Email Input with Verification
                  const Text('로그인 이메일', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: _buildTextField(
                          _emailController,
                          'example@email.com',
                          enabled: !_isEmailVerified,
                          keyboardType: TextInputType.emailAddress,
                        ),
                      ),
                      const SizedBox(width: 8),
                      ElevatedButton(
                        onPressed: _isEmailVerified || _isLoading ? null : _handleSendVerification,
                        style: ElevatedButton.styleFrom(
                          backgroundColor: const Color(0xFF2563EB),
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 15),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                          elevation: 0,
                        ),
                        child: Text(
                          _isEmailSent ? '재전송' : '인증요청',
                          style: const TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w700),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 16),

                  // Verification Code
                  if (_isEmailSent && !_isEmailVerified) ...[
                    const Text('이메일 인증코드', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                    const SizedBox(height: 6),
                    Row(
                      children: [
                        Expanded(
                          child: _buildTextField(_verifyCodeController, '인증코드 6자리 입력', keyboardType: TextInputType.number),
                        ),
                        const SizedBox(width: 8),
                        ElevatedButton(
                          onPressed: _isLoading ? null : _handleVerifyCode,
                          style: ElevatedButton.styleFrom(
                            backgroundColor: const Color(0xFF10B981),
                            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 15),
                            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                            elevation: 0,
                          ),
                          child: const Text('인증확인', style: TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w700)),
                        ),
                      ],
                    ),
                    const SizedBox(height: 16),
                  ],

                  if (_isEmailVerified)
                    Container(
                      padding: const EdgeInsets.all(10),
                      margin: const EdgeInsets.only(bottom: 16),
                      decoration: BoxDecoration(
                        color: const Color(0xFFECFDF5),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: const Color(0xFFA7F3D0)),
                      ),
                      child: const Row(
                        children: [
                          Icon(Icons.check_circle, size: 16, color: Color(0xFF10B981)),
                          SizedBox(width: 6),
                          Text('이메일 인증이 완료되었습니다.', style: TextStyle(color: Color(0xFF065F46), fontSize: 12, fontWeight: FontWeight.bold)),
                        ],
                      ),
                    ),

                  // Password
                  const Text('비밀번호', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  _buildTextField(_passwordController, '영문, 숫자, 특수문자 포함 8자 이상', obscureText: true),
                  const SizedBox(height: 16),

                  // Password Confirm
                  const Text('비밀번호 확인', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  _buildTextField(_passwordConfirmController, '비밀번호를 한 번 더 입력하세요', obscureText: true),
                  const SizedBox(height: 28),

                  // Register Button
                  ElevatedButton(
                    onPressed: _isLoading ? null : _handleRegister,
                    style: ElevatedButton.styleFrom(
                      backgroundColor: const Color(0xFF2563EB),
                      disabledBackgroundColor: const Color(0xFF93C5FD),
                      padding: const EdgeInsets.symmetric(vertical: 16),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                      elevation: 0,
                    ),
                    child: _isLoading
                        ? const SizedBox(
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(color: Colors.white, strokeWidth: 2.5),
                          )
                        : const Text('회원가입 완료', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Colors.white)),
                  ),
                  const SizedBox(height: 20),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildTextField(
    TextEditingController controller,
    String hint, {
    bool obscureText = false,
    bool enabled = true,
    TextInputType? keyboardType,
    List<TextInputFormatter>? inputFormatters,
  }) {
    final effectiveFormatters = inputFormatters ??
        (keyboardType == TextInputType.phone ? [PhoneNumberFormatter()] : null);
    return TextField(
      controller: controller,
      obscureText: obscureText,
      enabled: enabled,
      keyboardType: keyboardType,
      inputFormatters: effectiveFormatters,
      decoration: InputDecoration(
        hintText: hint,
        hintStyle: const TextStyle(color: Color(0xFF94A3B8), fontSize: 13),
        filled: true,
        fillColor: enabled ? Colors.white : const Color(0xFFF1F5F9),
        contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: Color(0xFFE2E8F0)),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: Color(0xFFE2E8F0)),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: Color(0xFF2563EB), width: 1.5),
        ),
      ),
    );
  }
}
