import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'services/api_service.dart';
import 'services/local_push.dart';
import 'services/push_navigation.dart';
import 'services/push_notification_service.dart';
import 'screens/login_screen.dart';
import 'screens/student/student_home_screen.dart';
import 'utils/network_helper.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // 앱이 꺼져 있을 때 오는 푸시를 받기 위한 백그라운드 핸들러
  FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);
  setupNetworkSecurity();
  await initializeDateFormatting('ko_KR', null);
  await ApiService().init();
  // 로컬 푸시 및 Firebase 알림 초기화 (알림 권한 요청 팝업 포함)
  await LocalPush.instance.init();
  await PushNotificationService().initialize();
  runApp(const TakeMeStudentApp());
}

class TakeMeStudentApp extends StatelessWidget {
  const TakeMeStudentApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      navigatorKey: appNavigatorKey, // 푸시 알림 클릭 시 화면 이동용
      title: 'TakeMe 중고등부 학생 통학',
      debugShowCheckedModeBanner: false,
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      supportedLocales: const [
        Locale('ko', 'KR'),
        Locale('en', 'US'),
      ],
      locale: const Locale('ko', 'KR'),
      theme: ThemeData(
        useMaterial3: true,
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF4F46E5), // Indigo for Middle/High School
          primary: const Color(0xFF4F46E5),
          surface: const Color(0xFFF8FAFC),
        ),
        scaffoldBackgroundColor: const Color(0xFFF8FAFC),
        appBarTheme: const AppBarTheme(
          backgroundColor: Colors.white,
          foregroundColor: Color(0xFF0F172A),
          elevation: 0,
          scrolledUnderElevation: 1,
          titleTextStyle: TextStyle(
            color: Color(0xFF0F172A),
            fontSize: 18,
            fontWeight: FontWeight.bold,
          ),
        ),
        cardTheme: CardThemeData(
          color: Colors.white,
          elevation: 0,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(16),
            side: const BorderSide(color: Color(0xFFE2E8F0)),
          ),
        ),
        inputDecorationTheme: InputDecorationTheme(
          filled: true,
          fillColor: const Color(0xFFF8FAFC),
          contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(12),
            borderSide: const BorderSide(color: Color(0xFFCBD5E1)),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(12),
            borderSide: const BorderSide(color: Color(0xFFE2E8F0)),
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(12),
            borderSide: const BorderSide(color: Color(0xFF4F46E5), width: 1.5),
          ),
        ),
        elevatedButtonTheme: ElevatedButtonThemeData(
          style: ElevatedButton.styleFrom(
            backgroundColor: const Color(0xFF4F46E5),
            foregroundColor: Colors.white,
            elevation: 0,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
            ),
            textStyle: const TextStyle(
              fontSize: 15,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ),
      home: const StudentInitialRouterScreen(),
    );
  }
}

class StudentInitialRouterScreen extends StatelessWidget {
  const StudentInitialRouterScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final api = ApiService();
    if (!api.isLoggedIn || api.currentUser == null) {
      return const LoginScreen();
    }

    final user = api.currentUser!;
    final role = user.role;
    final eduLevel = (user.educationLevel ?? '').trim();
    final isElementary = eduLevel.contains('초등') || eduLevel.toUpperCase().contains('ELEM');

    if (eduLevel.isNotEmpty && !isElementary) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        api.logout();
        showDialog(
          context: context,
          barrierDismissible: false,
          builder: (ctx) => AlertDialog(
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
            title: const Text('소속 기관 안내', style: TextStyle(fontWeight: FontWeight.bold)),
            content: Text('본 앱은 [초등부 학생 전용 앱]입니다.\n\n회원님의 소속은 [$eduLevel]이므로 해당 전용 앱을 이용해 주시기 바랍니다.'),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text('확인', style: TextStyle(fontWeight: FontWeight.bold)),
              ),
            ],
          ),
        );
      });
      return const LoginScreen();
    }

    if (role == 'STUDENT' || role == 'PARENT') {
      return const StudentHomeScreen();
    }

    WidgetsBinding.instance.addPostFrameCallback((_) {
      api.logout();
      showDialog(
        context: context,
        barrierDismissible: false,
        builder: (ctx) => AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
          title: const Text('초등부 접근 권한 안내', style: TextStyle(fontWeight: FontWeight.bold)),
          content: const Text('본 앱은 [초등부 학생 전용 앱]입니다.\n기사님 또는 선생님 계정은 해당 전용 앱을 이용해 주시기 바랍니다.'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('확인', style: TextStyle(fontWeight: FontWeight.bold)),
            ),
          ],
        ),
      );
    });

    return const LoginScreen();
  }
}
