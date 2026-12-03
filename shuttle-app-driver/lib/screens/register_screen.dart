import 'dart:async';
import 'package:flutter/material.dart';
import '../services/api_service.dart';
import '../utils/phone_formatter.dart';

class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key});

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  final String _selectedRole = 'DRIVER';
  int? _selectedVehicleId;
  String _selectedBusNumber = '';
  List<Map<String, dynamic>> _vehicleList = [];
  bool _vehiclesLoading = false;
  String? _vehiclesMessage;
  String _vehiclesLoadedFor = '';
  Timer? _authCodeDebounce;
  String _birthDate = '';

  final _authCodeController = TextEditingController();
  final _plateNumberController = TextEditingController();
  final _nameController = TextEditingController();
  final _phoneController = TextEditingController();
  final _parentNameController = TextEditingController();
  final _allergiesController = TextEditingController();
  final _emailController = TextEditingController();
  final _verifyCodeController = TextEditingController();
  final _passwordController = TextEditingController();
  final _passwordConfirmController = TextEditingController();

  bool _isEmailSent = false;
  bool _isEmailVerified = false;
  bool _isLoading = false;

  void _onAuthCodeChanged(String _) {
    _authCodeDebounce?.cancel();
    _authCodeDebounce = Timer(const Duration(milliseconds: 600), _loadVehicles);
  }

  Future<void> _loadVehicles() async {
    final code = _authCodeController.text.trim();
    if (code.isEmpty) {
      if (mounted) {
        setState(() {
          _vehicleList = [];
          _selectedVehicleId = null;
          _selectedBusNumber = '';
          _vehiclesMessage = null;
          _vehiclesLoadedFor = '';
        });
      }
      return;
    }
    if (code == _vehiclesLoadedFor) return;
    setState(() {
      _vehiclesLoading = true;
      _vehiclesMessage = null;
    });
    final res = await ApiService().verifyAuthCode(code);
    if (!mounted) return;
    setState(() {
      _vehiclesLoading = false;
      if (res['success'] == true) {
        _vehiclesLoadedFor = code;
        _vehicleList = List<Map<String, dynamic>>.from(res['vehicles'] as List? ?? []);
        if (!_vehicleList.any((v) => v['id'] == _selectedVehicleId)) {
          _selectedVehicleId = null;
          _selectedBusNumber = '';
        }
        _vehiclesMessage = _vehicleList.isEmpty ? '이 기관에 등록된 차량이 없습니다.' : null;
      } else {
        _vehicleList = [];
        _selectedVehicleId = null;
        _selectedBusNumber = '';
        _vehiclesLoadedFor = '';
        _vehiclesMessage = res['message']?.toString() ?? '차량 목록을 불러오지 못했습니다.';
      }
    });
  }

  Future<void> _pickBirthDate() async {
    final initial = DateTime.tryParse(_birthDate) ?? DateTime(1975, 1, 1);
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(1940),
      lastDate: DateTime.now(),
    );
    if (picked != null) {
      final y = picked.year.toString().padLeft(4, '0');
      final m = picked.month.toString().padLeft(2, '0');
      final d = picked.day.toString().padLeft(2, '0');
      setState(() => _birthDate = '$y-$m-$d');
    }
  }

  @override
  void dispose() {
    _authCodeDebounce?.cancel();
    _authCodeController.dispose();
    _plateNumberController.dispose();
    _nameController.dispose();
    _phoneController.dispose();
    _parentNameController.dispose();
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
    if (_selectedVehicleId == null) {
      _showMessage('담당 호차(차량)를 선택해주세요.');
      return;
    }
    if (_plateNumberController.text.trim().isEmpty) {
      _showMessage('차량번호를 입력해주세요.');
      return;
    }
    if (_nameController.text.trim().isEmpty) {
      _showMessage('기사님 성명을 입력해주세요.');
      return;
    }
    if (_birthDate.trim().isEmpty) {
      _showMessage('기사님 생년월일을 선택해주세요.');
      return;
    }
    if (_phoneController.text.replaceAll(RegExp(r'[^0-9]'), '').length < 10) {
      _showMessage('기사님 연락처를 올바르게 입력해주세요. (예: 010-1234-5678)');
      return;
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

    final res = await ApiService().register(
      email: _emailController.text.trim(),
      password: pw,
      name: _nameController.text.trim(),
      targetName: _nameController.text.trim(),
      authCode: _authCodeController.text.trim(),
      role: _selectedRole,
      vehicleId: _selectedVehicleId,
      busNumber: _selectedBusNumber,
      plateNumber: _plateNumberController.text.trim(),
      birthDate: _birthDate,
      phone: _phoneController.text.trim(),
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

                  // Role Fixed for Driver App
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                    decoration: BoxDecoration(
                      color: const Color(0xFFEFF6FF),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: const Color(0xFFBFDBFE)),
                    ),
                    child: const Row(
                      children: [
                        Icon(Icons.directions_bus_rounded, color: Color(0xFF1D4ED8), size: 22),
                        SizedBox(width: 10),
                        Text(
                          '통학버스 운행 기사님 회원가입',
                          style: TextStyle(fontWeight: FontWeight.bold, color: Color(0xFF1D4ED8), fontSize: 14),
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
                  _buildTextField(_authCodeController, '예: TAKEME123', onChanged: _onAuthCodeChanged),
                  const SizedBox(height: 16),

                  // Vehicle selector (담당 호차)
                  const Text('담당 호차 (차량)', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  DropdownButtonFormField<int>(
                    key: ValueKey('veh_${_vehicleList.map((v) => v['id']).join(',')}'),
                    initialValue: _selectedVehicleId,
                    hint: Text(
                      _vehiclesLoading
                          ? '차량 목록을 불러오는 중...'
                          : (_authCodeController.text.trim().isEmpty ? '기관 인증코드를 먼저 입력하세요' : '호차를 선택하세요'),
                      style: const TextStyle(fontSize: 14, color: Color(0xFF94A3B8)),
                    ),
                    decoration: InputDecoration(
                      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                      border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
                      filled: true,
                      fillColor: Colors.white,
                    ),
                    items: _vehicleList
                        .map((v) => DropdownMenuItem<int>(
                              value: int.tryParse('${v['id']}'),
                              child: Text('${v['busNumber']}'),
                            ))
                        .toList(),
                    onChanged: _vehicleList.isEmpty
                        ? null
                        : (val) {
                            final matched = _vehicleList.firstWhere(
                              (v) => int.tryParse('${v['id']}') == val,
                              orElse: () => {},
                            );
                            setState(() {
                              _selectedVehicleId = val;
                              _selectedBusNumber = matched['busNumber']?.toString() ?? '';
                            });
                          },
                  ),
                  if (_vehiclesMessage != null) ...[
                    const SizedBox(height: 6),
                    Text(_vehiclesMessage!, style: const TextStyle(fontSize: 12, color: Color(0xFFEF4444))),
                  ],
                  const SizedBox(height: 16),

                  // 차량번호
                  const Text('차량번호', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  _buildTextField(_plateNumberController, '예: 경기70자 4085'),
                  const SizedBox(height: 16),

                  // 기사님 성명
                  const Text('기사님 성명', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  _buildTextField(_nameController, '유치원에 등록된 기사님 성명 (예: 박기사)'),
                  const SizedBox(height: 16),

                  // 기사님 생년월일
                  const Text('기사님 생년월일', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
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
                            _birthDate.isEmpty ? '생년월일 선택 (YYYY-MM-DD)' : _birthDate,
                            style: TextStyle(
                              fontSize: 13,
                              color: _birthDate.isEmpty ? const Color(0xFF94A3B8) : const Color(0xFF0F172A),
                              fontWeight: _birthDate.isEmpty ? FontWeight.normal : FontWeight.w700,
                            ),
                          ),
                          const Icon(Icons.calendar_today_rounded, size: 18, color: Color(0xFF64748B)),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 16),

                  // 기사님 연락처 (3-4-4)
                  const Text('기사님 연락처', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: Color(0xFF334155))),
                  const SizedBox(height: 6),
                  _buildTextField(_phoneController, '010-1234-5678', keyboardType: TextInputType.phone),
                  const SizedBox(height: 16),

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
    ValueChanged<String>? onChanged,
  }) {
    return TextField(
      controller: controller,
      onChanged: onChanged,
      obscureText: obscureText,
      enabled: enabled,
      keyboardType: keyboardType,
      inputFormatters: keyboardType == TextInputType.phone ? [PhoneNumberFormatter()] : null,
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
